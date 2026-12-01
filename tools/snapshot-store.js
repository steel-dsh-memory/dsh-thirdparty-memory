/**
 * 管理器换存储目录时用：生成一致 SQLite 快照，或检查快照完整性。
 *
 *   node snapshot-store.js snapshot <source.sqlite> <target.sqlite>
 *   node snapshot-store.js check    <target.sqlite>
 *
 * VACUUM INTO 会读取一个一致快照，自动包含 WAL 中已提交的内容；
 * 不需要、也不应该手工复制 -wal / -shm。
 */
import { closeSync, existsSync, openSync, readSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

const [mode, source, target] = process.argv.slice(2)

function fail(message) {
  console.error(message)
  process.exit(2)
}

/** 只认真正的 SQLite 文件头。Node 的 SQLite 在 Windows 上会把合法 JSON 当成空库打开。 */
function isSqliteFile(file) {
  let fd
  try {
    fd = openSync(file, "r")
    const header = Buffer.alloc(16)
    const read = readSync(fd, header, 0, header.length, 0)
    return read === header.length && header.toString("latin1") === "SQLite format 3\0"
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* 已关闭 */ }
    }
  }
}

if (mode === "snapshot") {
  if (!source || !target) fail("usage: snapshot-store.js snapshot <source> <target>")
  if (!existsSync(source)) fail("source does not exist: " + source)
  // 0.4.7 的 JSON-in-.sqlite 混合文件必须先由记忆页的 0.4.10 自动修复；
  // 直接 VACUUM 会把它当成空库，生成一个“成功但空白”的快照。
  if (!isSqliteFile(source)) {
    fail("source is not a SQLite database (legacy JSON-in-.sqlite hybrid or corrupt); refusing to snapshot. Open the memory page once to let 0.4.10 repair it.")
  }
  const db = new DatabaseSync(source)
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    // SQLite 字符串字面量用单引号；路径里的单引号按 SQL 规则双写。
    db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'")
  } finally {
    db.close()
  }
  process.exit(0)
}

if (mode === "check") {
  if (!source) fail("usage: snapshot-store.js check <target>")
  if (!existsSync(source)) fail("target does not exist: " + source)
  if (!isSqliteFile(source)) fail("target is not a SQLite database: " + source)
  const db = new DatabaseSync(source)
  try {
    const row = db.prepare("PRAGMA quick_check").get()
    const result = String(row?.quick_check ?? "")
    if (result.toLowerCase() !== "ok") fail("quick_check: " + result)
  } finally {
    db.close()
  }
  process.exit(0)
}

fail("unknown mode: " + String(mode ?? ""))
