/**
 * dsh-thirdparty-memory — DSH 同源 HTTP 接口（Host 侧）
 *
 * 目的：让 DSH 设置面板里的「记忆」页（client.js，跑在浏览器里）能直接读写记忆库，
 * 而不必再依赖独立的记忆页进程（server.js 的 127.5.0.1:7891）。
 *
 * 为什么挂在 ctx.webServer 上：
 *   - 与 GUI 同源，浏览器 fetch 不加 CORS、不受端口漂移影响；
 *   - 随 DSH 生命周期启停，DSH 退出即关闭，不留孤儿进程；
 *   - 不需要用户额外开一个网页。
 *
 * server.js 那个独立页面仍然保留（老用户/桌面快捷方式在用），两者共用同一份
 * SQLite 库，读改写都走 mutateStore 的乐观锁，不会互相覆盖。
 *
 * 安全：只接受回环 Host（与 server.js 的 hostAllowed 同一策略），挡住 DNS rebinding。
 *
 * MIT License.
 */

import {
  CATEGORIES,
  MAX_CONTENT_BYTES,
  PRIORITIES,
  byteLength,
  dashboard,
  expiresFrom,
  mergeConfig,
  newId,
  normalizeEntry,
  normalizeForDedupe,
  nowIso,
  parseTags,
  renderInjection,
  storageInfo,
} from "./core.js"

/** 本插件的接口前缀。DSH 的 webServer 按前缀匹配，和内置 /api 不冲突。 */
export const API_PREFIX = "/plugins/dsh-thirdparty-memory/api"

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "127.5.0.1", "localhost", "::1"])

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  })
  response.end(body)
}

/**
 * 只要回环地址。端口不校验：DSH 的端口是变的（54953、3080…），
 * 而 Host 头里的端口本来就是同一个服务自己。
 */
function hostAllowed(header) {
  const raw = typeof header === "string" ? header.trim() : ""
  if (raw.length === 0) return true
  let hostname = raw.toLowerCase()
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]")
    if (end < 0) return false
    hostname = raw.slice(1, end + 1).toLowerCase()
  } else if (raw.includes(":")) {
    hostname = raw.slice(0, raw.lastIndexOf(":")).toLowerCase()
  }
  return LOOPBACK_HOSTNAMES.has(hostname)
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const type = String(request.headers["content-type"] ?? "")
    if (!type.toLowerCase().startsWith("application/json")) {
      reject(Object.assign(new Error("content-type 必须是 application/json"), { status: 415 }))
      return
    }
    const chunks = []
    let size = 0
    request.on("data", (chunk) => {
      size += chunk.length
      if (size > 128 * 1024) {
        reject(Object.assign(new Error("请求体过大"), { status: 413 }))
        request.resume()
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(Object.assign(new Error("请求体必须是 JSON 对象"), { status: 400 }))
          return
        }
        resolve(parsed)
      } catch {
        reject(Object.assign(new Error("请求体不是合法 JSON"), { status: 400 }))
      }
    })
    request.on("error", reject)
  })
}

/** 编号漂移时的固定响应：面板据此刷新后重试，避免改错条目。 */
const CONFIRM_MISMATCH = { error: "编号已变化，请刷新后重试", code: "MEMORY_CONFIRM_MISMATCH" }

/** 已注册路径 → 支持的方法，用于 405 + Allow 与 404 的分界。 */
const ROUTE_METHODS = {
  "/state": ["GET"],
  "/entry/add": ["POST"],
  "/entry/update": ["POST"],
  "/entry/delete": ["POST"],
  "/inbox": ["POST"],
  "/inbox/bulk": ["POST"],
  "/settings": ["POST"],
}

/** 同时按 id 与编号定位，两者不一致就报 mismatch（与 server.js 同一策略）。 */
function findEntryChecked(store, body) {
  const id = typeof body.id === "string" ? body.id.trim() : ""
  const number = Number(body.number)
  const hasNumber = Number.isSafeInteger(number) && number >= 1
  if (id.length > 0) {
    const entry = store.entries.find((item) => item.id === id)
    if (hasNumber && store.entries[number - 1]?.id !== id) return { entry: undefined, mismatch: true }
    return { entry }
  }
  if (hasNumber) return { entry: store.entries[number - 1] }
  return { entry: undefined }
}

/**
 * 注册记忆接口。
 *
 * @param webServer  ctx.webServer（由调用方软取，缺失时不会走到这里）
 * @param deps {
 *   dataFile: string,
 *   legacyFile: string,
 *   config: () => object,      // 插件运行时配置（Config 校验后的值）
 *   flags: (store) => object,  // 生效开关（enabled / autoExtract / judgeMode）
 *   read: () => Store,
 *   mutate: (fn) => any,
 * }
 * @returns 取消注册的函数
 */
export function registerMemoryApi(webServer, deps) {
  const buildState = () => {
    const store = deps.read()
    const config = mergeConfig(deps.config(), store.settings)
    const flags = deps.flags(store)
    const allMode = String(config.injectMode) === "all"
    const rendered = renderInjection(store, { query: "", sessionId: "", config, all: allMode })
    const projects = [...new Set(store.entries.map((entry) => entry.project).filter(Boolean))]
    const dash = dashboard(store, { query: "", sessionId: "", config, all: allMode })
    // 记忆关闭时不再注入任何东西：面板上的字节/条数必须归零，
    // 否则用户会以为「关掉了还在往提示词里塞」。
    if (!flags.enabled) {
      dash.injected = { always: 0, project: 0, ephemeral: 0, matched: 0, index: 0 }
      dash.bytes = 0
      dash.tokens = 0
    }
    return {
      plugin: "dsh-thirdparty-memory",
      dataFile: deps.dataFile,
      storage: storageInfo(deps.dataFile, { legacyFile: deps.legacyFile, preferJson: true }),
      degraded: store.degraded ?? null,
      effective: flags,
      settings: {
        enabled: store.settings.enabled !== false,
        autoExtract: store.settings.autoExtract !== false,
        judgeMode: String(store.settings.judgeMode ?? flags.judgeMode ?? "model"),
      },
      config: {
        injectMode: config.injectMode,
        maxBytes: config.maxBytes,
        maxEntries: config.maxEntries,
        vector: config.vector,
      },
      entries: store.entries.map((entry, offset) => ({ ...entry, number: offset + 1 })),
      dashboard: dash,
      preview: {
        bytes: flags.enabled ? rendered.bytes : 0,
        tokens: flags.enabled ? rendered.tokens : 0,
      },
      projects,
    }
  }

  const handle = async (request, response) => {
    if (!hostAllowed(request.headers.host)) {
      sendJson(response, 421, { error: "只接受本机回环地址访问" })
      return
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    const route = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) || "/" : url.pathname
    const method = request.method ?? "GET"

    // 先认路径、再认方法：不存在的方法组合回 405 并带 Allow，未知路径才是 404。
    const allowed = ROUTE_METHODS[route]
    if (allowed === undefined) {
      sendJson(response, 404, { error: "not found" })
      return
    }
    if (!allowed.includes(method)) {
      sendJson(response, 405, { error: "method not allowed", allow: allowed.join(", ") })
      return
    }

    if (method === "GET" && route === "/state") {
      sendJson(response, 200, buildState())
      return
    }

    const body = await readJsonBody(request)

    if (route === "/entry/add") {
      const content = typeof body.content === "string" ? body.content.trim() : ""
      if (content.length === 0) {
        sendJson(response, 400, { error: "内容不能为空" })
        return
      }
      if (byteLength(content) > MAX_CONTENT_BYTES) {
        sendJson(response, 400, { error: `内容超过 ${MAX_CONTENT_BYTES} 字节，请拆成多条` })
        return
      }
      const normalized = normalizeForDedupe(content)
      const state = deps.mutate((store) => {
        if (store.entries.some((entry) => normalizeForDedupe(entry.content) === normalized)) return { duplicate: true }
        const stamp = nowIso()
        store.entries.push(normalizeEntry({
          id: newId(),
          content,
          category: CATEGORIES.includes(body.category) ? body.category : "general",
          project: typeof body.project === "string" ? body.project.trim() : "",
          priority: PRIORITIES.includes(body.priority) ? body.priority : "medium",
          tags: parseTags(body.tags),
          source: "user",
          status: "active",
          expiresAt: expiresFrom(body.ttlDays),
          createdAt: stamp,
          updatedAt: stamp,
        }))
        return { added: true }
      })
      if (state?.duplicate) {
        sendJson(response, 409, { error: "已经有完全相同的一条记忆了" })
        return
      }
      sendJson(response, 200, buildState())
      return
    }

    if (route === "/entry/update") {
      const nextContent = typeof body.content === "string" ? body.content.trim() : ""
      if (nextContent.length > 0 && byteLength(nextContent) > MAX_CONTENT_BYTES) {
        sendJson(response, 400, { error: `内容超过 ${MAX_CONTENT_BYTES} 字节，请拆成多条` })
        return
      }
      const outcome = deps.mutate((store) => {
        const found = findEntryChecked(store, body)
        if (found.mismatch) return { mismatch: true }
        const entry = found.entry
        if (!entry) return { missing: true }
        if (nextContent.length > 0) entry.content = nextContent
        if (CATEGORIES.includes(body.category)) entry.category = body.category
        if (PRIORITIES.includes(body.priority)) entry.priority = body.priority
        if (["active", "pending", "rejected"].includes(body.status)) entry.status = body.status
        if (typeof body.project === "string") entry.project = body.project.trim()
        if (body.tags !== undefined) entry.tags = parseTags(body.tags)
        if (body.pinned !== undefined) entry.pinned = body.pinned === true
        if (body.ttlDays !== undefined) entry.expiresAt = expiresFrom(body.ttlDays)
        if (body.clearExpiry === true) entry.expiresAt = null
        entry.updatedAt = nowIso()
        return { entry }
      })
      if (outcome?.mismatch) {
        sendJson(response, 409, CONFIRM_MISMATCH)
        return
      }
      if (outcome?.missing) {
        sendJson(response, 404, { error: "没找到这条记忆" })
        return
      }
      sendJson(response, 200, buildState())
      return
    }

    if (route === "/entry/delete") {
      // 删除必须二次确认：用户点一次按钮就没了，是数据安全事故。
      if (body.confirm !== true) {
        sendJson(response, 409, { error: "删除需要二次确认：请带上 confirm: true" })
        return
      }
      const outcome = deps.mutate((store) => {
        const found = findEntryChecked(store, body)
        if (found.mismatch) return { mismatch: true }
        const entry = found.entry
        if (!entry) return { missing: true }
        store.entries = store.entries.filter((item) => item.id !== entry.id)
        return { removed: entry.id }
      })
      if (outcome?.mismatch) {
        sendJson(response, 409, CONFIRM_MISMATCH)
        return
      }
      if (outcome?.missing) {
        sendJson(response, 404, { error: "没找到这条记忆" })
        return
      }
      sendJson(response, 200, buildState())
      return
    }

    if (route === "/inbox") {
      const action = typeof body.action === "string" ? body.action : ""
      if (action !== "accept" && action !== "reject" && action !== "edit") {
        sendJson(response, 400, { error: "action 必须是 accept / reject / edit" })
        return
      }
      const nextContent = typeof body.content === "string" ? body.content.trim() : ""
      if (nextContent.length > 0 && byteLength(nextContent) > MAX_CONTENT_BYTES) {
        sendJson(response, 400, { error: `内容超过 ${MAX_CONTENT_BYTES} 字节，请拆成多条` })
        return
      }
      const applyFields = (entry) => {
        if (nextContent.length > 0) entry.content = nextContent
        if (CATEGORIES.includes(body.category)) entry.category = body.category
        if (PRIORITIES.includes(body.priority)) entry.priority = body.priority
        if (typeof body.project === "string") entry.project = body.project.trim()
        if (body.tags !== undefined) entry.tags = parseTags(body.tags)
        if (body.ttlDays !== undefined) entry.expiresAt = expiresFrom(body.ttlDays)
      }
      const outcome = deps.mutate((store) => {
        const found = findEntryChecked(store, body)
        if (found.mismatch) return { mismatch: true }
        const entry = found.entry
        if (!entry) return { missing: true }
        if (action === "reject") {
          entry.status = "rejected"
        } else if (action === "edit") {
          applyFields(entry)
        } else {
          applyFields(entry)
          entry.status = "active"
        }
        entry.updatedAt = nowIso()
        return { entry }
      })
      if (outcome?.mismatch) {
        sendJson(response, 409, CONFIRM_MISMATCH)
        return
      }
      if (outcome?.missing) {
        sendJson(response, 404, { error: "没找到这条记忆" })
        return
      }
      sendJson(response, 200, buildState())
      return
    }

    if (route === "/inbox/bulk") {
      const action = String(body.action ?? "")
      // 批量操作不可撤销，未知 action 一律拒绝，不能默认当成 accept。
      if (action !== "accept" && action !== "reject") {
        sendJson(response, 400, { error: "action 必须是 accept 或 reject" })
        return
      }
      const count = deps.mutate((store) => {
        let touched = 0
        for (const entry of store.entries) {
          if (entry.status !== "pending") continue
          entry.status = action === "reject" ? "rejected" : "active"
          entry.updatedAt = nowIso()
          touched += 1
        }
        return touched
      })
      sendJson(response, 200, { touched: count, state: buildState() })
      return
    }

    if (route === "/settings") {
      if (body.injectMode !== undefined && body.injectMode !== "relevant" && body.injectMode !== "all") {
        sendJson(response, 400, { error: "injectMode 必须是 relevant 或 all" })
        return
      }
      if (body.showIndex !== undefined && typeof body.showIndex !== "boolean") {
        sendJson(response, 400, { error: "showIndex 必须是布尔值" })
        return
      }
      if (body.judgeMode !== undefined && !["model", "rules", "off"].includes(String(body.judgeMode))) {
        sendJson(response, 400, { error: "judgeMode 必须是 model / rules / off" })
        return
      }
      deps.mutate((store) => {
        const settings = store.settings
        if (body.reset === true) store.settings = {}
        if (typeof body.enabled === "boolean") settings.enabled = body.enabled
        if (typeof body.autoExtract === "boolean") settings.autoExtract = body.autoExtract
        if (body.judgeMode === "model" || body.judgeMode === "rules" || body.judgeMode === "off") settings.judgeMode = body.judgeMode
        if (body.injectMode === "relevant" || body.injectMode === "all") settings.injectMode = body.injectMode
        if (typeof body.showIndex === "boolean") settings.showIndex = body.showIndex
        return null
      })
      sendJson(response, 200, buildState())
      return
    }

    sendJson(response, 404, { error: "not found" })
  }

  return webServer.register({
    kind: "prefix",
    path: API_PREFIX,
    handler: (request, response) => {
      handle(request, response).catch((error) => {
        if (response.headersSent) {
          response.end()
          return
        }
        sendJson(response, error?.status ?? 500, { error: String(error?.message ?? error) })
      })
    },
  })
}
