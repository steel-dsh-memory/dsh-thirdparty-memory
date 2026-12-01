/**
 * 管理器换存储目录时用：生成一致 SQLite 快照，或检查快照完整性。
 *
 *   node snapshot-store.js snapshot <source.sqlite> <target.sqlite>
 *   node snapshot-store.js check    <target.sqlite>
 *
 * VACUUM INTO 会读取一个一致快照，自动包含 WAL 中已提交的内容；
 * 不需要、也不应该手工复制 -wal / -shm。
 */
import { DatabaseSync } from "node:sqlite"

const [mode, source, target] = process.argv.slice(2)

function fail(message) {
  console.error(message)
  process.exit(2)
}

if (mode === "snapshot") {
  if (!source || !target) fail("usage: snapshot-store.js snapshot <source> <target>")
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
