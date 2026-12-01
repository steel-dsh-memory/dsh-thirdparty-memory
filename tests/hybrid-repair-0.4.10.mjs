/**
 * 0.4.10 JSON-in-.sqlite hybrid repair:
 *   - valid hybrid JSON is migrated to real SQLite and becomes writable;
 *   - original bytes are preserved in a .hybrid_json_* backup;
 *   - a newer .json sibling wins (does not resurrect a cleared library);
 *   - arbitrary junk / invalid JSON stays degraded and byte-identical.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadStore, saveStore, storageInfo } from "../core.js"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const root = mkdtempSync(join(tmpdir(), "dsh-hybrid-"))
const old = new Date("2026-01-01T00:00:00Z")
const fresh = new Date("2026-06-01T00:00:00Z")

function sha(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}
function writeStore(file, entries) {
  writeFileSync(file, JSON.stringify({ version: 2, entries, settings: { lang: "zh-CN" } }, null, 2))
}
function entry(id, content) {
  return { id, content, category: "general", status: "active", source: "manual", createdAt: old.toISOString(), updatedAt: old.toISOString() }
}
function sqliteHeader(file) {
  return readFileSync(file).subarray(0, 16).toString("latin1") === "SQLite format 3\0"
}

try {
  // A. hybrid only: repair + write through
  {
    const dir = join(root, "only-hybrid")
    const target = join(dir, "memory.sqlite")
    mkdirSync(dir, { recursive: true })
    writeStore(target, [entry("a", "旧记忆 A"), entry("b", "旧记忆 B")])
    const before = sha(target)
    const store = loadStore(target)
    assert.equal(store.entries.length, 2)
    assert.equal(store.degraded, undefined)
    assert.ok(sqliteHeader(target), "hybrid must become a real SQLite database")
    assert.ok(existsSync(join(dir, "memory.json")), "JSON sibling should be materialized")
    const backups = readdirSync(dir).filter((name) => name.startsWith("memory.sqlite.hybrid_json_"))
    assert.equal(backups.length, 1)
    assert.equal(sha(join(dir, backups[0])), before, "hybrid backup must be byte-identical")
    const info = storageInfo(target)
    assert.equal(info.backend, "sqlite")
    assert.ok(info.hybridRepairedFrom.includes("memory.sqlite.hybrid_json_"))

    saveStore(target, { ...store, entries: [...store.entries, entry("c", "新记忆 C")] })
    assert.equal(loadStore(target).entries.length, 3)
  }

  // A2. concurrent readers: exactly one repair, everyone sees the data
  {
    const dir = join(root, "concurrent")
    const target = join(dir, "memory.sqlite")
    mkdirSync(dir, { recursive: true })
    writeStore(target, [entry("a", "并发记忆 A"), entry("b", "并发记忆 B")])
    const childCode = `
      import { loadStore } from "./core.js";
      const s = loadStore(process.env.TARGET);
      console.log(JSON.stringify({ n: s.entries.length, reason: s.degraded?.reason ?? "" }));
    `
    const results = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
        cwd: repoRoot,
        env: { ...process.env, TARGET: target },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let out = ""
      let err = ""
      child.stdout.on("data", (chunk) => { out += chunk })
      child.stderr.on("data", (chunk) => { err += chunk })
      child.on("error", reject)
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(err || `child exit ${code}`))
        else resolve(JSON.parse(out.trim().split("\n").pop()))
      })
    })))
    for (const result of results) {
      assert.equal(result.n, 2)
      assert.equal(result.reason, "")
    }
    assert.equal(loadStore(target).entries.length, 2)
    assert.equal(readdirSync(dir).filter((name) => name.startsWith("memory.sqlite.hybrid_json_")).length, 1)
  }

  // B. newer .json sibling wins; hybrid is backed up, not resurrected
  {
    const dir = join(root, "json-wins")
    const target = join(dir, "memory.sqlite")
    const json = join(dir, "memory.json")
    mkdirSync(dir, { recursive: true })
    writeStore(target, [entry("old", "不该复活")])
    writeStore(json, [entry("new", "当前库")])
    utimesSync(target, old, old)
    utimesSync(json, fresh, fresh)
    const store = loadStore(target)
    assert.equal(store.entries.length, 1)
    assert.equal(store.entries[0].content, "当前库")
    assert.equal(store.degraded, undefined)
    assert.ok(sqliteHeader(target))
    assert.ok(readdirSync(dir).some((name) => name.startsWith("memory.sqlite.hybrid_json_")))
  }

  // C. arbitrary junk remains degraded, byte-identical, unwritable
  {
    const dir = join(root, "junk")
    const target = join(dir, "memory.sqlite")
    mkdirSync(dir, { recursive: true })
    writeFileSync(target, "not a database — 这不是 JSON")
    const before = sha(target)
    const store = loadStore(target)
    assert.ok(store.degraded, "junk must still degrade")
    assert.equal(sha(target), before)
    assert.throws(() => saveStore(target, { ...store, entries: [entry("x", "不该写")] }), /MEMORY_DEGRADED/)
  }

  // E. valid JSON but not a store: never hand it to SQLite open (Windows would treat it as empty)
  {
    const dir = join(root, "json-not-store")
    const target = join(dir, "memory.sqlite")
    mkdirSync(dir, { recursive: true })
    writeFileSync(target, JSON.stringify({ hello: "world" }))
    const before = sha(target)
    const store = loadStore(target)
    assert.ok(store.degraded, "valid non-store JSON must degrade")
    assert.equal(store.entries.length, 0)
    assert.equal(sha(target), before)
    assert.equal(readdirSync(dir).filter((name) => name.includes("hybrid_json_")).length, 0)
    assert.throws(() => saveStore(target, { ...store, entries: [entry("x", "不该写")] }), /MEMORY_DEGRADED/)
  }

  // G. manager snapshot helper must refuse a hybrid instead of VACUUM-ing an empty DB
  {
    const dir = join(root, "snapshot-guard")
    const target = join(dir, "memory.sqlite")
    const snapshot = join(dir, "snapshot.sqlite")
    mkdirSync(dir, { recursive: true })
    writeStore(target, [entry("a", "快照守卫 A")])
    const before = sha(target)
    const result = spawnSync(process.execPath, [
      join(repoRoot, "tools", "snapshot-store.js"),
      "snapshot", target, snapshot,
    ], { encoding: "utf8" })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /refusing to snapshot/)
    assert.equal(existsSync(snapshot), false)
    assert.equal(sha(target), before)
  }

  // F. another live process holds the repair lock: read-only, bytes untouched, no open
  {
    const dir = join(root, "lock-held")
    const target = join(dir, "memory.sqlite")
    const lock = target + ".hybrid_repair.lock"
    mkdirSync(dir, { recursive: true })
    writeStore(target, [entry("a", "锁内记忆 A"), entry("b", "锁内记忆 B")])
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    const before = sha(target)
    const store = loadStore(target)
    assert.ok(store.degraded, "lock held must degrade")
    assert.equal(store.entries.length, 2)
    assert.equal(sha(target), before)
    assert.equal(readdirSync(dir).filter((name) => name.includes("hybrid_json_")).length, 0)
    assert.throws(() => saveStore(target, { ...store, entries: [entry("x", "不该写")] }), /MEMORY_DEGRADED/)
  }

  // D. invalid .json sibling is backed up; valid hybrid is used and JSON is repaired
  {
    const dir = join(root, "invalid-json")
    const target = join(dir, "memory.sqlite")
    const json = join(dir, "memory.json")
    mkdirSync(dir, { recursive: true })
    writeStore(target, [entry("h", "混合文件里的记忆")])
    writeFileSync(json, "{ broken")
    const store = loadStore(target)
    assert.equal(store.entries.length, 1)
    assert.equal(store.degraded, undefined)
    assert.ok(sqliteHeader(target))
    assert.equal(JSON.parse(readFileSync(json, "utf8")).entries.length, 1)
    assert.ok(readdirSync(dir).some((name) => name.startsWith("memory.json.bak_hybrid_")))
  }
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows may hold SQLite handles */ }
}

console.log("0.4.10 hybrid repair: all checks passed")
