/**
 * 0.4.8 storage-safety regressions:
 *   - interrupted migration leaves an empty DB + old JSON -> degraded, not silent 0;
 *   - .migrating marker retries the migration;
 *   - no-SQLite fallback writes memory.json, never memory.sqlite;
 *   - VACUUM INTO snapshot keeps all committed entries.
 *
 * Run: node tests/p1-safety-0.4.8.mjs
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { jsonPathFor, loadStore, saveStore, migrationMarker, migrationSentinel } from "../core.js"

const root = mkdtempSync(join(tmpdir(), "dsh-p1-safety-"))
const entry = { id: "old-1", content: "旧记忆", category: "general", status: "active" }

function run(code, env, extraArgs = []) {
  const result = spawnSync(process.execPath, [...extraArgs, "--input-type=module", "-e", code], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout.trim()
}

function makeEmptyDb(target) {
  saveStore(target, { version: 2, entries: [], settings: {} })
}

function makeCrashedDb(target, oldJson) {
  makeEmptyDb(target)
  const db = new DatabaseSync(target)
  db.prepare("UPDATE meta SET v='0' WHERE k='revision'").run()
  db.prepare("DELETE FROM meta WHERE k IN ('migrated_at','migrated_from')").run()
  db.close()
  if (existsSync(migrationSentinel(target))) rmSync(migrationSentinel(target))
  writeFileSync(oldJson, JSON.stringify({ version: 2, entries: [entry] }))
}

try {
  assert.equal(jsonPathFor("C:\\data\\memory.sqlite"), "C:\\data\\memory.json")
  assert.equal(jsonPathFor("C:\\data\\memory.json"), "C:\\data\\memory.json")
  assert.equal(jsonPathFor("/data/memory.sqlite3"), "/data/memory.json")

  // 1. Empty DB with revision=0 + old JSON: must be degraded, not silent empty.
  {
    const dir = join(root, "crashed")
    const target = join(dir, "memory.sqlite")
    const oldJson = join(dir, "memory.json")
    makeCrashedDb(target, oldJson)
    const out = run(
      `import { loadStore } from "./core.js"; const s = loadStore(process.env.TARGET, {}); console.log(JSON.stringify({ n: s.entries.length, reason: s.degraded?.reason ?? "" }))`,
      { TARGET: target },
    )
    const parsed = JSON.parse(out)
    assert.equal(parsed.n, 0)
    assert.match(parsed.reason, /迁移中断/)
  }

  // 2. A .migrating marker retries and imports the old JSON.
  {
    const dir = join(root, "marker")
    const target = join(dir, "memory.sqlite")
    const oldJson = join(dir, "memory.json")
    makeCrashedDb(target, oldJson)
    writeFileSync(migrationMarker(target), JSON.stringify({ source: oldJson }))
    const out = run(
      `import { loadStore } from "./core.js"; const s = loadStore(process.env.TARGET, {}); console.log(JSON.stringify({ n: s.entries.length, reason: s.degraded?.reason ?? "" }))`,
      { TARGET: target },
    )
    const parsed = JSON.parse(out)
    assert.equal(parsed.n, 1)
    assert.equal(parsed.reason, "")
  }

  // 3. Node <22.5 fallback: read legacy, write sibling memory.json, never the .sqlite path.
  {
    const dir = join(root, "fallback")
    const target = join(dir, "memory.sqlite")
    const legacy = join(dir, "legacy.json")
    mkdirSync(dir, { recursive: true })
    writeFileSync(legacy, JSON.stringify({ version: 2, entries: [entry] }))
    const code = `
      import { loadStore, saveStore, jsonPathFor } from "./core.js";
      const s = loadStore(process.env.TARGET, { legacyFile: process.env.LEGACY });
      saveStore(process.env.TARGET, { ...s, entries: [...s.entries, { id: "new-1", content: "新记忆", category: "general", status: "active" }] });
      console.log(JSON.stringify({ json: jsonPathFor(process.env.TARGET) }));
    `
    const out = run(code, { TARGET: target, LEGACY: legacy }, ["--no-experimental-sqlite"])
    assert.equal(existsSync(target), false, "fallback must not write JSON into memory.sqlite")
    assert.equal(existsSync(JSON.parse(out).json), true)
    const read = run(
      `import { loadStore } from "./core.js"; const s = loadStore(process.env.TARGET, { legacyFile: process.env.LEGACY }); console.log(JSON.stringify({ n: s.entries.length, reason: s.degraded?.reason ?? "" }))`,
      { TARGET: target, LEGACY: legacy },
    )
    const parsed = JSON.parse(read)
    assert.equal(parsed.n, 2)
    assert.equal(parsed.reason, "")
  }

  // 4. VACUUM INTO snapshot is readable and quick_check clean.
  {
    const dir = join(root, "snapshot")
    const source = join(dir, "source.sqlite")
    const copy = join(dir, "copy.sqlite")
    saveStore(source, { version: 2, entries: [entry], settings: {} })
    const snapshot = spawnSync(process.execPath, ["tools/snapshot-store.js", "snapshot", source, copy], {
      cwd: process.cwd(),
      encoding: "utf8",
    })
    assert.equal(snapshot.status, 0, snapshot.stderr)
    const check = spawnSync(process.execPath, ["tools/snapshot-store.js", "check", copy], {
      cwd: process.cwd(),
      encoding: "utf8",
    })
    assert.equal(check.status, 0, check.stderr)
    const s = loadStore(copy, {})
    assert.equal(s.entries.length, 1)
  }
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows may still hold a SQLite handle */ }
}

console.log("0.4.8 storage safety: all checks passed")
