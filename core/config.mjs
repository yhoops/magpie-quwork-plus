export const ID = "quwork-plus"
export const LEGACY_ID = "quwork"
export const DEFAULT_INVITE = "440597"
export const DEFAULT_PORT = 4492
export const MODEL_BASE = "https://llm.quwork.cn/v1"
export const PLATFORM_BASE = "https://llm.rrzu.com"
export const WEB_LOGIN_URL = "https://quwork.cn/"
export const CLIENT_VERSION = "1.7.5"
export const PI_VERSION = "1.5.0"
export const ENV_HEADERS = Object.freeze({ "X-QurWork-Env": "prod", "X-QurWork-Version": CLIENT_VERSION, Accept: "application/json" })
export const TOKEN_TTL_MS = 7200000, REFRESH_WINDOW_MS = 3600000, REFRESH_THROTTLE_MS = 60000
export const CATALOG_TIMEOUT_MS = 10000, PLATFORM_TIMEOUT_MS = 10000, EXHAUSTED_REST_MS = 1800000
export const IMPORT_MOST = 100
export const FALLBACK = Symbol.for("magpie.fellBack")
export const QUOTA_PREFIX = "额度 · ", STOP_PREFIX = "停用 · ", NOTE_PREFIX = "说明 · "

export const DEFAULT_MODELS = Object.freeze([
  { id: "kimi-k2.7-code", name: "Kimi-K2.7-Code", contextWindow: 1000000, maxTokens: 128000, supportsImage: false },
  { id: "glm-5.2", name: "GLM-5.2", contextWindow: 1000000, maxTokens: 128000, supportsImage: false },
  { id: "qwen3.7-plus", name: "Qwen3.7-Plus", contextWindow: 1000000, maxTokens: 128000, supportsImage: true },
  { id: "MiniMax-M2.5", name: "MiniMax-M2.5", contextWindow: 1000000, maxTokens: 32768, supportsImage: false },
  { id: "kimi-k2.6", name: "Kimi-K2.6", contextWindow: 1000000, maxTokens: 262144, supportsImage: true },
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", contextWindow: 1000000, maxTokens: 128000, supportsImage: true },
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: 1000000, maxTokens: 384000, supportsImage: true },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro 正式版", contextWindow: 1000000, maxTokens: 384000, supportsImage: false },
  { id: "qwen3.8-max", name: "Qwen3.8-Max", contextWindow: 1000000, maxTokens: 128000, supportsImage: false },
  { id: "qwen3.8-flash", name: "Qwen3.8-Flash", contextWindow: 1000000, maxTokens: 128000, supportsImage: true },
])

export const pick = (value) => String(value ?? "").trim()
export const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
export const normalizeBase = (value, fallback) => pick(value).replace(/\/+$/, "") || fallback
export const fmtPoints = (value) => Number(value).toFixed(2)

export function compact(obj) {
  if (!isObject(obj)) return {}
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== ""))
}

export function accountIdOf(input = {}) {
  const token = pick(input.llmToken)
  return pick(input.phone) || pick(input.uid) || (token ? `llm_token:${token.slice(0, 8)}` : "") || pick(input.label) || "quwork-account"
}

export function num(value) {
  if (value === undefined || value === null || value === "") return undefined
  const n = Number(typeof value === "string" ? value.trim() : value)
  return Number.isFinite(n) ? n : undefined
}

export function toMillis(value) {
  if (value === undefined || value === null || value === "") return 0
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) return n < 1e11 ? n * 1000 : n
  return Number.isFinite(Date.parse(String(value))) ? Date.parse(String(value)) : 0
}

export function expirationOf(value) {
  const n = Number(typeof value === "string" ? value.trim() : value)
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? Math.round(n * 1000) : Math.round(n)) : 0
}

export function expiresToSec(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? (n >= 1e11 ? Math.round(n / 1000) : Math.round(n)) : 0
}

export function clientUserAgent(env = {}) {
  const node = String(env.nodeVersion ?? globalThis.process?.versions?.node ?? "0.0.0").replace(/^v/, "")
  return `pi/${PI_VERSION} (${env.platform ?? globalThis.process?.platform ?? "win32"}; node/v${node}; ${env.arch ?? globalThis.process?.arch ?? "x64"})`
}

export function isDeepseekModel(model) {
  const m = String(model ?? "").trim().toLowerCase()
  return m.startsWith("deepseek-") || m.startsWith("deepseek/")
}

export function shapeBody(body) {
  if (!isObject(body)) return body
  const out = { ...body, stream: true }
  if (out.stream_options === undefined || out.stream_options === null) out.stream_options = { include_usage: true }
  if (!isDeepseekModel(out.model)) return out
  out.reasoning_effort = out.reasoning_effort === undefined ? "high" : out.reasoning_effort
  if (out.thinking === undefined || out.thinking === null) out.thinking = { type: String(out.reasoning_effort).toLowerCase() === "off" ? "disabled" : "enabled" }
  return out
}

export function readJwtClaims(token) {
  const raw = pick(token), parts = raw.split(".")
  if (parts.length < 2) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    const iat = Number(payload?.iat), exp = Number(payload?.exp)
    return Number.isFinite(iat) && Number.isFinite(exp) && iat > 0 && exp > 0 ? { iat, exp } : null
  } catch {
    return null
  }
}

export function pastHalfLife(iatSec, expSec, nowSec = Math.floor(Date.now() / 1000)) {
  const iat = Number(iatSec), exp = Number(expSec), now = Number(nowSec)
  if (!Number.isFinite(exp) || !Number.isFinite(now) || exp <= now) return true
  const total = exp - iat
  return !Number.isFinite(total) || total <= 0 || exp - now <= total * 0.5
}

export function expiresAtOf({ expire = 0, issuedAt = Date.now() } = {}) {
  const exp = Number(expire) || 0
  if (exp > 0) return exp >= 1e11 ? Math.round(exp / 1000) : exp
  return Math.round((Number(issuedAt) + TOKEN_TTL_MS) / 1000)
}

export function needsRefresh(expiresAtSec, { nowMs = Date.now(), windowMs = REFRESH_WINDOW_MS, iatSec } = {}) {
  const exp = Number(expiresAtSec), iat = Number(iatSec)
  if (Number.isFinite(exp) && Number.isFinite(iat) && iat > 0 && exp > iat) return pastHalfLife(iat, exp, Math.floor(nowMs / 1000))
  return (Number(expiresAtSec) || 0) * 1000 <= nowMs + windowMs
}

export function warnWith(log) {
  return (message) => {
    try {
      log?.warn?.(message)
    } catch {
      /* logging must not break callers */
    }
  }
}