// QuWork Plus local workspace HTTP service. Routes and payloads follow IMPLEMENTATION.md.

import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { makeRuntime, MODEL_BASE, PLATFORM_BASE, DEFAULT_INVITE } from "../core/runtime.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const INVITE_CODE = DEFAULT_INVITE
const DEFAULT_SETTINGS = Object.freeze({ port: 4492, autoRefresh: false, concurrency: 2, historyPages: 3 })
const validPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535
const SETTINGS_RULES = Object.freeze({
  port: validPort,
  autoRefresh: (v) => typeof v === "boolean",
  concurrency: (v) => Number.isInteger(v) && v >= 1 && v <= 64,
  historyPages: (v) => Number.isInteger(v) && v >= 1 && v <= 20,
})
const CACHE_FIELDS = Object.freeze(["credits", "invite", "reward", "gifts"])
const STATIC_TYPES = Object.freeze({
  "workspace.html": "text/html; charset=utf-8",
  "workspace.js": "text/javascript; charset=utf-8",
  "account-status.mjs": "text/javascript; charset=utf-8",
  "csv.mjs": "text/javascript; charset=utf-8",
  "workspace.css": "text/css; charset=utf-8",
})
const WECHAT_TTL_MS = 10 * 60 * 1000
const WECHAT_AUTH_URL = "https://open.weixin.qq.com/connect/qrconnect"
const WECHAT_APP_ID = "wxac3315fe86ebb901"
const WECHAT_REDIRECT_URI = "https://llm.rrzu.com/oauth/wechat"
const WECHAT_CALLBACK_ORIGIN = "https://llm.rrzu.com"
const WECHAT_CALLBACK_PATH = "/oauth/wechat"
const BODY_LIMIT = 1 << 20
const PAGE_SIZE = 10
const MAX_TASKS = 32
const MAX_WECHAT_STATES = 256
const INT64_MAX = 9223372036854775807n
const ALLOWED_METHODS = "GET, POST, HEAD, OPTIONS"

// Per-account platform actions. `cache` names the state cache field; `pick` shapes the result/cache value.
const ACTIONS = Object.freeze({
  credits: { path: "/api/user/self", method: "GET", version: false, cache: "credits", pick: (data) => data?.points_entitlement ?? null },
  invite: { path: "/api/user/invite/summary", method: "GET", cache: "invite" },
  bind: { path: "/api/user/activate", method: "POST", body: (params) => ({ invite_code: params.code, device_identifier: params.deviceId, device_uuid: "" }) },
  reward: { path: "/api/user/daily-reward/status", method: "GET", cache: "reward" },
  claim: { path: "/api/user/daily-reward/claim", method: "POST", body: () => ({}) },
  gifts: { path: "/api/user/benefit/monthly-gifts", method: "GET", cache: "gifts" },
  redeem: { path: "/api/user/benefit/redeem", method: "POST", rawBody: (params) => params.rawBody },
})

const has = Object.hasOwn
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const httpError = (status, message) => Object.assign(new Error(message), { status })
const fail = (message) => ({ ok: false, message, error: message })
const short = (value, max = 200) => String(value ?? "").trim().slice(0, max)
const errorText = (error) => short(error?.message ?? error ?? "未知错误")
const redact = (text) => String(text ?? "").replace(/Bearer\s+\S+/gi, "Bearer ***").replace(/[A-Za-z0-9._~+/=-]{24,}/g, "***")
const isJsonContentType = (value) => String(value ?? "").split(";")[0].trim().toLowerCase() === "application/json"

const pickSettings = (raw, strict) => {
  const out = {}
  for (const [key, valid] of Object.entries(SETTINGS_RULES)) {
    if (!isPlainObject(raw) || !has(raw, key)) continue
    if (valid(raw[key])) out[key] = raw[key]
    else if (strict) throw httpError(400, `设置 ${key} 不合法`)
  }
  return out
}
const sanitizeSettings = (raw) => ({ ...DEFAULT_SETTINGS, ...pickSettings(raw, false) })

const selectAccounts = (accounts, keys) => {
  if (keys === undefined) return accounts
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string")) throw httpError(400, "keys 必须是字符串数组")
  const wanted = new Set(keys)
  return accounts.filter((account) => wanted.has(account.key))
}

const runPool = async (items, limit, worker, signal) => {
  const out = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(items.length, Math.max(1, Number(limit) || 1)) }, async () => {
    while (next < items.length && !signal?.aborted) {
      const index = next++
      out[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return out
}

const callPlatform = async (rt, path, call) => {
  try { return await rt.platform(path, call) } catch (error) { return { ok: false, message: errorText(error) } }
}

const normalizeOrderId = (value) => {
  let digits
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) digits = String(value)
  else if (typeof value === "string" && /^\d{1,19}$/.test(value.trim())) digits = value.trim().replace(/^0+/, "")
  else throw httpError(400, "订单号必须是正 int64，大数请用十进制字符串提交")
  if (!digits || BigInt(digits) > INT64_MAX) throw httpError(400, "订单号超出 int64 范围")
  return digits
}

const normalizeInviteCode = (value) => {
  if (value === undefined || value === null) return INVITE_CODE
  if (typeof value !== "string") throw httpError(400, "邀请码必须是字符串")
  const code = value.trim()
  if (code.length > 64) throw httpError(400, "邀请码过长")
  return code || INVITE_CODE
}

const parseWechatCallback = (raw) => {
  const text = typeof raw === "string" ? raw.trim() : ""
  if (!text || text.startsWith("/") || text.startsWith("#")) return null
  let query
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    let url
    try { url = new URL(text) } catch { return null }
    if (url.origin !== WECHAT_CALLBACK_ORIGIN || url.pathname !== WECHAT_CALLBACK_PATH) return null
    query = url.searchParams
  } else {
    query = new URLSearchParams(text.replace(/^\?/, "").split("#")[0])
  }
  return { code: String(query.get("code") ?? ""), state: String(query.get("state") ?? "") }
}

const normalizeOrigins = (input) => {
  const list = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[\s,]+/) : []
  return new Set(list.map((item) => String(item).trim().replace(/\/+$/, "")).filter(Boolean))
}

const isAllowedOrigin = (origin, extra) => {
  if (!origin || origin === "null" || extra.has(origin)) return true
  try {
    const url = new URL(origin)
    return /^https?:$/.test(url.protocol) && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)
  } catch { return false }
}

const readCache = (runtime) => {
  const raw = runtime.store.read("cache", {})
  const out = {}
  for (const [key, value] of Object.entries(isPlainObject(raw) ? raw : {})) {
    if (!isPlainObject(value)) continue
    const entry = {}
    if (typeof value.at === "number") entry.at = value.at
    for (const field of CACHE_FIELDS) if (has(value, field)) entry[field] = value[field] ?? null
    out[key] = entry
  }
  return out
}

const readJsonBody = async (req) => {
  const chunks = []
  let size = 0
  let oversized = false
  try {
    for await (const chunk of req) {
      size += chunk.length
      if (size > BODY_LIMIT) oversized = true
      else chunks.push(chunk)
    }
  } catch { throw httpError(400, "读取请求体失败") }
  if (oversized) throw httpError(413, "请求体过大")
  const raw = Buffer.concat(chunks).toString("utf8")
  if (!raw.trim()) return {}
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw httpError(400, "请求体不是合法 JSON") }
  if (!isPlainObject(parsed)) throw httpError(400, "请求体必须是 JSON 对象")
  return parsed
}

const writeJson = (res, status, body, headers, head = false) => {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    ...headers,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(Buffer.byteLength(text)),
  })
  res.end(head ? undefined : text)
}

const sendStatic = (res, staticDir, name, headers, head) => {
  let data = null
  try { data = readFileSync(join(staticDir, name)) } catch { /* missing file */ }
  const ok = Boolean(data)
  const body = ok ? data : Buffer.from("not found")
  res.writeHead(ok ? 200 : 404, {
    ...headers,
    "Content-Type": ok ? STATIC_TYPES[name] : "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(body.length),
  })
  res.end(head ? undefined : body)
}

const listenOnce = (server, port) => new Promise((resolve) => {
  const onError = (error) => {
    server.removeListener("listening", onListening)
    resolve({ ok: false, inUse: error?.code === "EADDRINUSE", reason: errorText(error) })
  }
  const onListening = () => {
    server.removeListener("error", onError)
    const address = server.address()
    resolve({ ok: true, port: typeof address === "object" && address ? address.port : port })
  }
  server.once("error", onError)
  server.once("listening", onListening)
  try { server.listen(port, "127.0.0.1") } catch (error) { onError(error) }
})

export function createWorkspace(options = {}) {
  const directory = String(options.directory ?? "").trim()
  const staticDir = options.staticDir ? String(options.staticDir) : HERE
  const extraOrigins = normalizeOrigins(options.origins ?? options.allowedOrigins)
  const now = typeof options.now === "function" ? options.now : () => Date.now()
  const log = options.log ?? console
  const settingsPath = options.settingsPath ? String(options.settingsPath) : join(directory, "quwork-plus-settings.json")
  const lifecycle = new AbortController()

  const explicitModelBase = options.modelBaseUrl ?? options.baseUrl
  const settingsBase = typeof options.autoRefresh === "boolean" ? { ...DEFAULT_SETTINGS, autoRefresh: options.autoRefresh } : DEFAULT_SETTINGS
  const managedPort = validPort(options.managedPort) ? options.managedPort : null

  const rt = options.runtime ?? makeRuntime({ ...options, directory, now })
  const baseUrls = {
    modelBaseUrl: String(explicitModelBase ?? rt.modelBaseUrl ?? MODEL_BASE),
    platformBaseUrl: String(options.platformBaseUrl ?? rt.platformBaseUrl ?? PLATFORM_BASE),
  }
  const readStoredSettings = () => ({ ...settingsBase, ...pickSettings(rt.store.read("settings", {}), false) })
  const readSettings = () => (managedPort ? { ...readStoredSettings(), port: managedPort } : readStoredSettings())
  const mutateCache = (mutate) => {
    const cache = readCache(rt)
    mutate(cache)
    rt.store.write("cache", cache)
  }

  const tasks = new Map()
  const wechatStates = new Map()
  const trimTasks = () => {
    for (const [id, task] of tasks) {
      if (tasks.size <= MAX_TASKS) return
      if (!task.running) tasks.delete(id)
    }
    while (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value)
  }
  const purgeWechatStates = () => {
    const stamp = now()
    for (const [state, issued] of wechatStates) if (stamp - issued.at > WECHAT_TTL_MS) wechatStates.delete(state)
  }

  const stateBody = async () => {
    const cache = readCache(rt)
    const cacheView = {}
    const accounts = rt.store.list().map((account) => {
      if (cache[account.key]) cacheView[account.key] = cache[account.key]
      return {
        key: account.key,
        accountId: String(account.accountId ?? account.phone ?? ""),
        phone: String(account.phone ?? ""),
        hasPlatformToken: Boolean(String(account.token ?? "").trim()),
        expire: Number(account.expire) || 0,
      }
    })
    return {
      ok: true, accounts, cache: cacheView, settings: readSettings(), inviteCode: INVITE_CODE,
      ...baseUrls, settingsPath,
      ...(managedPort ? { portManaged: true } : {}),
    }
  }

  const settingsGet = () => ({
    ok: true, settings: readSettings(), settingsPath,
    ...(managedPort ? { portManaged: true } : {}),
  })

  const settingsSave = async (input) => {
    const patch = pickSettings(input, true)
    if (managedPort) {
      if (has(patch, "port") && patch.port !== managedPort) {
        throw httpError(400, `端口由 Magpie 配置管理，当前为 ${managedPort}`)
      }
      delete patch.port
    }
    const settings = { ...readStoredSettings(), ...patch }
    rt.store.write("settings", settings)
    return {
      ok: true, settings: managedPort ? { ...settings, port: managedPort } : settings, settingsPath,
      ...(managedPort ? { portManaged: true } : {}),
    }
  }

  const accountsImport = async (input) => {
    if (typeof input.text !== "string" || !input.text.trim()) throw httpError(400, "缺少导入内容")
    let parsed
    try { parsed = await rt.importAccounts([input.text], { signal: lifecycle.signal }) } catch (error) { return { ok: true, imported: 0, errors: [errorText(error)] } }
    let imported = 0
    const errors = []
    for (const item of Array.isArray(parsed) ? parsed : []) {
      if (item?.type !== "success") {
        errors.push(short(item?.error || "导入失败"))
        continue
      }
      // importAccounts returns host-shaped access/refresh; store.put consumes llmToken/token.
      const entry = { ...item, llmToken: item.llmToken ?? item.access, token: item.token ?? item.refresh }
      if (entry.expire === undefined && item.expires !== undefined) entry.expire = item.expires
      delete entry.type
      try { await rt.store.put(entry); imported += 1 } catch (error) { errors.push(errorText(error)) }
    }
    return { ok: true, imported, errors }
  }

  const accountsDelete = async (input) => {
    if (!Array.isArray(input.keys) || !input.keys.length || input.keys.some((key) => typeof key !== "string" || !key.trim())) {
      throw httpError(400, "keys 必须是非空字符串数组")
    }
    const mine = new Set(rt.store.list().map((account) => account.key))
    const hit = [...new Set(input.keys)].filter((key) => mine.has(key))
    if (!hit.length) return { ok: true, removed: 0 }
    const count = await rt.store.remove(hit)
    mutateCache((cache) => { for (const key of hit) delete cache[key] })
    return { ok: true, removed: Number.isInteger(count) ? count : hit.length }
  }

  const execute = async (input) => {
    const action = input.action
    if (action === "models") {
      const selected = selectAccounts(rt.store.list(), input.keys)
      const at = now()
      if (!selected.length) return { ok: true, results: [], at }
      let outcome
      try { outcome = await rt.refreshModels(selected[0]) } catch (error) { outcome = { ok: false, message: errorText(error) } }
      const ok = outcome?.ok === true
      const data = { count: Number(outcome?.count) || 0 }
      const message = short(outcome?.message || "模型目录刷新失败")
      const results = selected.map((account) => (ok ? { key: account.key, ok: true, data } : { key: account.key, ok: false, message }))
      return { ok: true, results, at }
    }
    const spec = typeof action === "string" && has(ACTIONS, action) ? ACTIONS[action] : null
    if (!spec) throw httpError(400, "未知操作")
    const params = action === "bind"
      ? { code: normalizeInviteCode(input.code), deviceId: String(rt.deviceId?.() ?? "") }
      : action === "redeem"
        ? { rawBody: `{"order_id":${normalizeOrderId(input.orderId)}}` }
        : {}
    const selected = selectAccounts(rt.store.list(), input.keys)
    const settings = readSettings()
    const updates = {}
    const results = await runPool(selected, settings.concurrency, async (account) => {
      const key = account.key
      const token = String(account.token ?? "").trim()
      if (!token) return { key, ok: false, message: "没有平台 token" }
      const call = { token, method: spec.method, signal: lifecycle.signal }
      if (spec.version === false) call.version = false
      if (spec.body) call.body = spec.body(params)
      if (spec.rawBody) call.rawBody = spec.rawBody(params)
      const response = await callPlatform(rt, spec.path, call)
      if (!response?.ok) return { key, ok: false, message: short(response?.message || "平台请求失败") }
      const data = response.data ?? null
      const value = spec.pick ? spec.pick(data) : data
      if (spec.cache) updates[key] = { [spec.cache]: value, at: now() }
      const entry = { key, ok: true, data: value }
      if (value && typeof value === "object" && typeof value.message === "string" && value.message.trim()) entry.message = short(value.message)
      return entry
    }, lifecycle.signal)
    if (Object.keys(updates).length > 0) {
      mutateCache((cache) => {
        for (const [key, patch] of Object.entries(updates)) cache[key] = { ...(cache[key] ?? {}), ...patch }
      })
    }
    return { ok: true, results, at: now() }
  }

  const fetchHistory = async (rt, account, pages, signal) => {
    const key = account.key
    const token = String(account.token ?? "").trim()
    const records = []
    if (!token) return { key, ok: false, data: records, message: "没有平台 token" }
    for (let page = 1; page <= pages; page += 1) {
      if (signal?.aborted) return { key, ok: false, data: records, message: "任务已中止" }
      const path = `/api/user/invite/records?page=${page}&page_size=${PAGE_SIZE}`
      const response = await callPlatform(rt, path, { token, method: "GET", signal })
      if (!response?.ok) return { key, ok: false, data: records, message: short(response?.message || "读取邀请记录失败") }
      const list = Array.isArray(response.data?.list) ? response.data.list : []
      records.push(...list)
      const total = Number(response.data?.total)
      if (list.length < PAGE_SIZE || (total > 0 && records.length >= total)) break
    }
    return { key, ok: true, data: records }
  }

  const historyStart = async (input) => {
    const selected = selectAccounts(rt.store.list(), input.keys)
    const settings = readSettings()
    let pages = settings.historyPages
    if (input.pages !== undefined) {
      if (!Number.isInteger(input.pages) || input.pages < 1 || input.pages > 20) throw httpError(400, "pages 必须是 1-20 的整数")
      pages = input.pages
    }
    const task = { id: randomBytes(8).toString("hex"), running: selected.length > 0, slots: new Array(selected.length), completed: [] }
    tasks.set(task.id, task)
    trimTasks()
    if (selected.length > 0) {
      const signal = lifecycle.signal
      const complete = (index, result) => {
        if (task.slots[index]) return
        task.slots[index] = result
        task.completed.push(index)
      }
      void runPool(selected, settings.concurrency, async (account, index) => {
        complete(index, await fetchHistory(rt, account, pages, signal))
      }, signal).catch(() => {}).finally(() => {
        for (let index = 0; index < task.slots.length; index += 1) {
          if (!task.slots[index]) complete(index, { key: selected[index].key, ok: false, data: [], message: "任务已中止" })
        }
        task.running = false
      })
    }
    return { ok: true, taskId: task.id }
  }

  const taskState = (id, since) => {
    const task = tasks.get(id)
    if (!task) return null
    const state = { ok: true, running: task.running, done: task.completed.length, total: task.slots.length }
    if (since === null) return { ...state, result: task.slots.filter(Boolean) }
    const cursor = Number(since)
    if (!/^(?:0|[1-9][0-9]*)$/.test(since) || !Number.isSafeInteger(cursor) || cursor > state.done) {
      throw httpError(400, "邀请记录游标无效")
    }
    return { ...state, updates: task.completed.slice(cursor).map((index) => ({ index, result: task.slots[index] })) }
  }

  const wechatStart = async (input) => {
    const key = typeof input.key === "string" ? input.key.trim() : ""
    if (!key) throw httpError(400, "缺少账号 key")
    if (!rt.store.list().some((account) => account.key === key)) throw httpError(400, "账号不存在")
    purgeWechatStates()
    const state = randomBytes(16).toString("hex")
    wechatStates.set(state, { key, at: now() })
    while (wechatStates.size > MAX_WECHAT_STATES) wechatStates.delete(wechatStates.keys().next().value)
    const url = new URL(WECHAT_AUTH_URL)
    for (const [name, value] of Object.entries({ appid: WECHAT_APP_ID, redirect_uri: WECHAT_REDIRECT_URI, response_type: "code", scope: "snsapi_login", state })) url.searchParams.set(name, value)
    return { ok: true, url: url.href }
  }

  const wechatFinish = async (input) => {
    const key = typeof input.key === "string" ? input.key.trim() : ""
    if (!key) throw httpError(400, "缺少账号 key")
    const callback = parseWechatCallback(input.callbackUrl)
    if (!callback) throw httpError(400, "回调地址来源不受信任")
    if (!callback.code) throw httpError(400, "回调地址里没有 code")
    const issued = wechatStates.get(callback.state)
    if (!issued) throw httpError(400, "state 不匹配或已使用，请重新扫码")
    if (now() - issued.at > WECHAT_TTL_MS) {
      wechatStates.delete(callback.state)
      throw httpError(400, "state 已过期（10 分钟），请重新扫码")
    }
    if (issued.key !== key) throw httpError(400, "state 与账号不匹配，请重新扫码")
    const account = rt.store.list().find((item) => item.key === key)
    if (!account) throw httpError(400, "账号不存在")
    const token = String(account.token ?? "").trim()
    if (!token) throw httpError(400, "没有平台 token，无法绑定微信")
    wechatStates.delete(callback.state)
    purgeWechatStates()
    const query = new URLSearchParams({ code: callback.code, platform: "qurvis", state: callback.state })
    const exchanged = await callPlatform(rt, `/api/oauth/wechat?${query}`, { method: "GET", signal: lifecycle.signal })
    if (!exchanged?.ok) return { ok: false, message: short(exchanged?.message || "微信授权失败") }
    const wechatToken = String(exchanged.data?.wechat_token ?? exchanged.data?.wechatToken ?? "").trim()
    if (!wechatToken) return { ok: false, message: short(exchanged.data?.message || "微信未返回 wechat_token") }
    const bound = await callPlatform(rt, "/api/user/wechat/bind", { token, method: "POST", body: { wechat_token: wechatToken }, signal: lifecycle.signal })
    if (!bound?.ok) return { ok: false, message: short(bound?.message || "绑定失败") }
    return { ok: true, message: short(bound.data?.message || "绑定成功") }
  }

  const postRoutes = {
    "/api/settings": settingsSave,
    "/api/accounts/import": accountsImport,
    "/api/accounts/delete": accountsDelete,
    "/api/execute": execute,
    "/api/history": historyStart,
    "/api/wechat/start": wechatStart,
    "/api/wechat/finish": wechatFinish,
  }

  const handle = async (req, res) => {
    const method = req.method ?? "GET"
    const head = method === "HEAD"
    const { pathname: path, searchParams } = new URL(req.url ?? "/", "http://127.0.0.1")
    const pna = req.headers["access-control-request-private-network"] === "true"
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : ""
    const originAllowed = isAllowedOrigin(origin, extraOrigins)
    const cors = {
      "Access-Control-Allow-Methods": ALLOWED_METHODS,
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin, Access-Control-Request-Private-Network, Access-Control-Request-Method, Access-Control-Request-Headers",
    }
    if (origin && originAllowed) cors["Access-Control-Allow-Origin"] = origin
    if (pna) cors["Access-Control-Allow-Private-Network"] = "true"
    const json = (status, body, extra = {}) => writeJson(res, status, body, { ...cors, ...extra }, head)

    if (!originAllowed) return json(403, fail("来源不受信任"))
    if (method === "OPTIONS") {
      res.writeHead(204, { ...cors, "Access-Control-Max-Age": "600", "Cache-Control": "no-store" })
      return res.end()
    }
    if (method !== "GET" && method !== "HEAD" && method !== "POST") return json(405, fail("方法不允许"), { Allow: ALLOWED_METHODS })

    if (method === "GET" || method === "HEAD") {
      if (path === "/api/state") return json(200, await stateBody())
      if (path === "/api/settings") return json(200, await settingsGet())
      const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(path)
      if (taskMatch) {
        let id
        try { id = decodeURIComponent(taskMatch[1]) } catch { return json(404, fail("未知任务")) }
        const state = taskState(id, searchParams.get("since"))
        return state ? json(200, state) : json(404, fail("未知任务"))
      }
      if (path.startsWith("/api/")) return json(404, fail("未知接口"))
      if (path === "/") return sendStatic(res, staticDir, "workspace.html", cors, head)
      const name = basename(path)
      return sendStatic(res, staticDir, has(STATIC_TYPES, name) ? name : "workspace.html", cors, head)
    }

    const route = path.startsWith("/api/") && has(postRoutes, path) ? postRoutes[path] : null
    if (!route) return json(404, fail("未知接口"))
    if (!isJsonContentType(req.headers["content-type"])) return json(415, fail("Content-Type 必须为 application/json"))
    return json(200, await route(await readJsonBody(req)))
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.end()
      const status = error?.status >= 400 && error.status < 500 ? error.status : 500
      if (status === 500) log?.warn?.(`quwork-plus workspace: ${req.method} ${String(req.url ?? "").split("?")[0]} 失败: ${redact(errorText(error))}`)
      const origin = typeof req.headers?.origin === "string" ? req.headers.origin.trim() : ""
      const headers = origin && isAllowedOrigin(origin, extraOrigins) ? { "Access-Control-Allow-Origin": origin } : {}
      writeJson(res, status, fail(status === 500 ? "内部错误" : short(error.message)), headers, req.method === "HEAD")
    })
  })
  server.on("close", () => {
    lifecycle.abort()
    wechatStates.clear()
  })
  return server
}

export async function startWorkspace(input = {}, options = {}) {
  const directory = String(input?.directory ?? options?.directory ?? "").trim()
  const managedPort = validPort(options.managedPort) ? options.managedPort : null
  const config = { ...options, directory }
  const runtime = options.runtime ?? makeRuntime(config)
  const explicit = options.port
  const start = managedPort ?? (explicit === 0 || validPort(explicit) ? explicit : sanitizeSettings(runtime.store.read("settings", {})).port)
  const candidates = managedPort || start === 0 ? [start] : [start, start + 1, start + 2].filter((port) => port < 65536)
  const log = options.log ?? console
  let lastReason = ""
  for (const port of candidates) {
    const server = createWorkspace({ ...config, runtime })
    const outcome = await listenOnce(server, port)
    if (outcome.ok) {
      if (!managedPort && start > 0 && outcome.port > 0) runtime.store.write("settings", { ...pickSettings(runtime.store.read("settings", {}), false), port: outcome.port })
      const close = () => new Promise((done) => {
        server.close(() => done())
        server.closeAllConnections?.()
      })
      return { ok: true, port: outcome.port, close }
    }
    lastReason = outcome.reason
    if (!outcome.inUse) break
  }
  const reason = managedPort
    ? `Magpie 工作台端口 ${managedPort} 不可用: ${lastReason || "监听失败"}`
    : lastReason || `${start}~${start + 2} 都被占用`
  if (managedPort) log?.warn?.(`quwork-plus workspace: ${reason}`)
  return { ok: false, port: 0, close: async () => {}, reason }
}
