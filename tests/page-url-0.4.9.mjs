/**
 * 0.4.9 launcher URL regression: the VBS/bat launchers must open the same
 * pageHost/pagePort that server.js uses. --print-url only parses config.
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

const root = mkdtempSync(join(tmpdir(), "dsh-page-url-"))
const patch = join(root, "patch.yml")
const emptyPatch = join(root, "empty.yml")
writeFileSync(emptyPatch, "plugins: []\n")
writeFileSync(
  patch,
  `plugins:
  - id: thirdparty-memory
    config:
      dataFile: '${join(root, "memory.json").replace(/\\/g, "/")}'
      pageHost: '127.0.0.1'
      pagePort: 8127
`,
)

function url(extraEnv = {}) {
  const result = spawnSync(process.execPath, ["server.js", "--print-url"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      MEMORY_PATCH_FILE: patch,
      MEMORY_PAGE_HOST: "",
      MEMORY_PAGE_PORT: "",
      USERPROFILE: join(root, "nouser"),
      APPDATA: join(root, "noapp"),
      DSH_HOME: join(root, "nodsh"),
      ...extraEnv,
    },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout.trim()
}

try {
  assert.equal(url(), "http://127.0.0.1:8127/")
  assert.equal(url({ MEMORY_PAGE_PORT: "8128" }), "http://127.0.0.1:8128/")

  const wildcard = join(root, "wildcard.yml")
  writeFileSync(wildcard, "plugins:\n  - id: thirdparty-memory\n    config:\n      pageHost: '0.0.0.0'\n      pagePort: 8129\n")
  assert.equal(url({ MEMORY_PATCH_FILE: wildcard }), "http://127.0.0.1:8129/")

  const fallback = url({ MEMORY_PATCH_FILE: emptyPatch })
  assert.match(fallback, /^http:\/\/127\.5\.0\.1:7891\/$/)

  // --print-url 只解析配置，不能创建/打开记忆库。
  assert.equal(existsSync(join(root, "memory.json")), false)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log("0.4.9 launcher URL: all checks passed")
