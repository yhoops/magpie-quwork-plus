import {
  DEFAULT_INVITE,
  DEFAULT_PORT,
  ID,
  MODEL_BASE,
  PLATFORM_BASE,
  REFRESH_THROTTLE_MS,
  expiresAtOf,
  expirationOf,
  isObject,
  needsRefresh,
  normalizeBase,
  pick,
  readJwtClaims,
  warnWith,
} from "./config.mjs"
import { createStore } from "./store.mjs"
import { collectImport } from "./importer.mjs"
import { createCatalog } from "./catalog.mjs"
import { createUsage } from "./usage.mjs"
import { createLoader } from "./loader.mjs"
import { createMethods, deviceIdentifierFrom, makeOpenExternal } from "./login.mjs"
import { readLocalCredential } from "./browser.mjs"
import { makePlatform } from "./http.mjs"

export { ID, DEFAULT_INVITE, DEFAULT_PORT, MODEL_BASE, PLATFORM_BASE }

export function makeRuntime(options = {}) {
  const directory = pick(options.directory ?? options.configDir)
  const modelBaseUrl = normalizeBase(options.modelBaseUrl ?? options.baseUrl, MODEL_BASE)
  const platformBaseUrl = normalizeBase(options.platformBaseUrl, PLATFORM_BASE)
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : (...args) => globalThis.fetch(...args)
  const now = typeof options.now === "function" ? options.now : () => Date.now()
  const log = options.log ?? console
  const warn = warnWith(log)
  const store = createStore(directory)
  const platform = makePlatform({ platformBaseUrl, fetchImpl })
  const fixedDevice = pick(options.deviceId)
  let computedDevice = ""
  const deviceId = () => fixedDevice || (computedDevice ||= deviceIdentifierFrom())

  const catalog = createCatalog({ store, directory, base: modelBaseUrl, fetchImpl, log, now })
  const usage = createUsage({ platform, log, now })

  const lastRefresh = new Map()
  async function refresh(auth = {}) {
    const token = pick(auth?.token) || pick(auth?.refresh)
    const llmToken = pick(auth?.llmToken) || pick(auth?.access)
    if (!token || !llmToken) return { refreshed: false, reason: "no-platform-token" }
    const nowMs = now()
    const expiresAt = expiresAtOf({ expire: auth?.expire ?? auth?.expires, issuedAt: nowMs })
    const claims = readJwtClaims(auth?.token) ?? readJwtClaims(llmToken)
    const iatSec = Number(auth?.iat) > 0 ? Number(auth.iat) : claims?.iat
    if (!needsRefresh(expiresAt, { nowMs, iatSec })) return { refreshed: false, reason: "not-due" }
    if (nowMs - (lastRefresh.get(llmToken) ?? 0) < REFRESH_THROTTLE_MS) return { refreshed: false, reason: "throttled" }
    lastRefresh.set(llmToken, nowMs)
    try {
      const r = await platform("/api/user/refresh", { token, method: "GET", version: false })
      if (!r.ok) {
        warn(`quwork-plus: 续期失败（${r.status ? `HTTP ${r.status}` : "网络"}），保持原 token`)
        return { refreshed: false, reason: r.status ? `http-${r.status}` : "network" }
      }
      const d = isObject(r.data) ? r.data : {}
      const nextToken = pick(d.token)
      if (!nextToken) return (warn("quwork-plus: 续期响应里没有 token，保持原 token"), { refreshed: false, reason: "no-token-in-response" })
      const expire = Number(d.expire) || expiresAtOf({ issuedAt: nowMs })
      if (!directory) return { refreshed: true, expire, persisted: false }
      const written = store.updateToken(llmToken, nextToken, expire)
      if (!written.ok) return (warn(`quwork-plus: 续期成功但落盘失败（${written.reason}）`), { refreshed: true, expire, persisted: false })
      return { refreshed: true, expire, persisted: true, key: written.key }
    } catch (e) {
      warn(`quwork-plus: 续期异常（不影响请求）：${String(e?.message ?? e).slice(0, 160)}`)
      return { refreshed: false, reason: "exception" }
    }
  }

  async function checkin(auth = {}) {
    const token = pick(auth?.token) || pick(auth?.refresh)
    if (!token) return { outcome: "ineligible", message: "只配置了模型 token，读不到平台签到状态（补一个平台 token 即可）" }
    try {
      const status = await platform("/api/user/daily-reward/status", { token })
      const d = status.ok && isObject(status.data) ? status.data : {}
      const streak = Number(d.consecutive_days) || 0, until = expirationOf(d.next_refresh_at), withUntil = until ? { until } : {}
      if (d.claimed === true) return { outcome: "done", ...(streak > 0 ? { streak } : {}), message: `今天已经签过了${streak > 0 ? `（连续 ${streak} 天）` : ""}`, ...withUntil }
      if (d.wechat_required === true) return { outcome: "ineligible", message: "该账号签到前需要先绑定微信（wechat_bind_required）", ...withUntil }
      const claim = await platform("/api/user/daily-reward/claim", { token, method: "POST", body: {} })
      if (!claim.ok) {
        const said = [pick(claim.message), pick(claim.data?.error_code)].filter(Boolean).join(" ")
        if (/已(经)?(签|领取)|今日已|already|claimed|repeated|重复/i.test(said)) return { outcome: "done", message: `今天已经签过了：${said}` }
        if (/wechat|微信|bind_required/i.test(said)) return { outcome: "ineligible", message: `该账号签到前需要先绑定微信：${said}` }
        return { outcome: "failed", message: said || "签到请求被上游拒绝（没有给出原因）" }
      }
      const data = isObject(claim.data) ? claim.data : {}
      const granted = Number(data.granted) || 0, claimStreak = Number(data.consecutive_days) || 0, points = Number(data.points) || 0
      const message = `签到成功 +${granted} 积分${claimStreak > 0 ? `（连续 ${claimStreak} 天）` : ""}${points > 0 ? `，当前共 ${points} 积分` : ""}`
      return { outcome: "claimed", ...(granted > 0 ? { credit: granted } : {}), ...(claimStreak > 0 ? { streak: claimStreak } : {}), message }
    } catch (e) {
      const message = String(e?.message ?? e).slice(0, 300)
      warn(`quwork-plus: 签到异常：${message.slice(0, 160)}`)
      return { outcome: "failed", message }
    }
  }

  const openExternal = typeof options.openExternal === "function" ? options.openExternal : makeOpenExternal({ platform: options.platform, spawnImpl: options.spawnImpl, log })
  const readLocal = typeof options.readLocal === "function" ? options.readLocal : () => readLocalCredential()
  const loader = createLoader({ modelBaseUrl, fetchImpl, log, refresh, bodyMode: options.bodyMode, userAgent: options.userAgent })
  const methods = createMethods({ store, platformBaseUrl, fetchImpl, log, platform, defaults: { ...options, openExternal, readLocal, deviceId } })

  return {
    id: ID,
    directory,
    modelBaseUrl,
    platformBaseUrl,
    store,
    importAccounts(texts, opts = {}) {
      const list = Array.isArray(texts) ? texts : typeof texts === "string" ? [texts] : []
      const existing = new Map(store.list().filter((a) => a.llmToken).map((a) => [a.llmToken, a.key]))
      return collectImport(list, { signal: opts?.signal, existing, log })
    },
    platform,
    models: catalog.models,
    refreshModels: catalog.refreshModels,
    usage,
    refresh,
    loader,
    methods,
    checkin,
    deviceId,
    openExternal,
  }
}
