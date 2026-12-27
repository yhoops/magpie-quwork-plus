import { ID, makeRuntime, DEFAULT_PORT } from "./core/runtime.mjs"

const AUTH_OPTIONS = [
  ["autorefresh", "打开工作台时刷新积分", "Refresh credits when the workspace opens", "打开工作台后自动拉取一次平台积分，默认关闭，不进行定时刷新。", "Fetch platform credits once when the workspace opens. Off by default."],
  ["pollfaster", "加快浏览器登录轮询", "Poll faster during browser sign-in", "浏览器登录后读取本机登录态的间隔：关闭为 3 秒，开启为 1 秒。", "How often browser sign-in reads local credentials: 3 seconds off, 1 second on."],
].map(([key, zh, en, zhDesc, enDesc]) => ({
  key, label: zh, labels: { zh, en }, description: zhDesc, descriptions: { zh: zhDesc, en: enDesc }, default: false,
}))

const ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2452c9"/><path d="M32 15v34M15 32h34" stroke="#fff" stroke-width="8" stroke-linecap="round"/></svg>')}`

const IMPORT_FROM = "QuWork Plus 账号 UTF-8 JSON（单对象、数组、version:1 容器或 NDJSON；字段 llmToken 必需，token/phone/uid/expire 可选）"
const IMPORT_FROMS = {
  zh: IMPORT_FROM,
  "zh-TW": "QuWork Plus 帳號 UTF-8 JSON（單物件、陣列、version:1 容器或 NDJSON；欄位 llmToken 必需，token/phone/uid/expire 可選）",
  en: "QuWork Plus account UTF-8 JSON (llmToken required; token/phone/uid/expire optional; object, array, version:1 container or NDJSON)",
}

export const QuWorkPlusPlugin = async (input = {}, options = {}) => {
  const configDir = String(input?.directory ?? options?.configDir ?? "").trim()
  const log = input?.client?.app?.log
    ? { warn: (message) => input.client.app.log({ body: { service: ID, level: "warn", message } }) }
    : (options?.log ?? console)
  const readOption = (key, fallback = false) => {
    try {
      const value = input?.magpie?.option?.(ID, key)
      return typeof value === "boolean" ? value : fallback
    } catch {
      return fallback
    }
  }
  const runtime = makeRuntime({ ...options, directory: configDir, modelBaseUrl: options?.modelBaseUrl ?? options?.baseUrl, log })
  const api = runtime.modelBaseUrl
  const withAuth = async (getAuth, fn) => {
    let auth = {}
    try { auth = (await getAuth()) ?? {} } catch { auth = {} }
    return fn(auth)
  }
  return {
    config(cfg) {
      if (!cfg || typeof cfg !== "object") return
      cfg.provider ??= {}
      const provider = cfg.provider[ID] ??= {}
      provider.name ??= "QuWork Plus"
      provider.npm ??= "@ai-sdk/openai-compatible"
      provider.api ??= api
      provider.baseURL ??= api
      provider.options ??= {}
      provider.options.baseURL ??= api
    },
    auth: {
      provider: ID,
      icon: ICON,
      methods: runtime.methods({ client: input?.client, option: (key) => readOption(key, false), pollIntervalMs: options?.pollIntervalMs }),
      loader: (getAuth, provider) => runtime.loader(getAuth, provider),
      usage: (getAuth) => withAuth(getAuth, runtime.usage),
      options: AUTH_OPTIONS.map((o) => ({ ...o, labels: { ...o.labels }, descriptions: { ...o.descriptions } })),
      checkin: (getAuth) => withAuth(getAuth, runtime.checkin),
      importFrom: IMPORT_FROM,
      importFroms: { ...IMPORT_FROMS },
      import: (texts, ctx = {}) => runtime.importAccounts(texts, { signal: ctx?.signal }),
    },
    provider: { id: ID, models: (provider = {}, ctx = {}) => runtime.models(provider, ctx) },
  }
}

const normalizeServicePort = (value) => {
  // Match Magpie's TrimSpace and decimal Atoi, including the desktop bridge fallback.
  const port = typeof value === "string" ? Number(/^\p{White_Space}*([+-]?[0-9]+)\p{White_Space}*$/u.exec(value)?.[1]) : value
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_PORT
}

export const QuWorkPlusWorkspace = async (input = {}, options = {}) => {
  const { startWorkspace } = await import("./console/server.mjs")
  let autoRefresh
  try {
    const value = input?.magpie?.option?.(ID, "autorefresh")
    if (typeof value === "boolean") autoRefresh = value
  } catch {
    autoRefresh = undefined
  }
  const hosted = { ...options, managedPort: normalizeServicePort(options?.port) }
  if (autoRefresh !== undefined) hosted.autoRefresh = autoRefresh
  return startWorkspace(input, hosted)
}
