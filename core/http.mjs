import { ENV_HEADERS, PLATFORM_BASE, PLATFORM_TIMEOUT_MS, normalizeBase, pick } from "./config.mjs"

export function makePlatform({ platformBaseUrl, fetchImpl, timeoutMs = PLATFORM_TIMEOUT_MS } = {}) {
  const base = normalizeBase(platformBaseUrl, PLATFORM_BASE)
  const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args))
  return async function platform(path, opts = {}) {
    const token = pick(opts.token)
    const headers = new Headers({ Accept: "application/json" })
    if (opts.version !== false) for (const [k, v] of Object.entries(ENV_HEADERS)) headers.set(k, v)
    if (token) headers.set("Authorization", `Bearer ${token}`)
    const init = { method: pick(opts.method).toUpperCase() || "GET", headers, signal: opts.signal ?? AbortSignal.timeout(timeoutMs) }
    const form = opts.formBody ?? opts.form
    if (form !== undefined) {
      headers.set("Content-Type", "application/x-www-form-urlencoded")
      init.body = typeof form === "string" ? form : new URLSearchParams(form).toString()
    } else if (typeof opts.rawBody === "string") {
      headers.set("Content-Type", "application/json")
      init.body = opts.rawBody
    } else if (opts.body !== undefined) {
      headers.set("Content-Type", "application/json")
      init.body = JSON.stringify(opts.body)
    }
    const suffix = String(path ?? "")
    const target = `${base}${suffix.startsWith("/") ? suffix : `/${suffix}`}`
    const sanitize = (text) => {
      const s = String(text ?? "")
      return token.length >= 6 ? s.split(token).join("***") : s
    }
    let resp
    try { resp = await doFetch(target, init) } catch (e) {
      return { ok: false, data: {}, message: sanitize(`网络错误：${String(e?.message ?? e).slice(0, 120)}`), status: 0 }
    }
    const body = await resp.json().catch(() => null)
    const isBody = body && typeof body === "object"
    const data = isBody && body.data !== undefined && body.data !== null ? body.data : isBody ? body : {}
    if (isBody && body.error_code !== undefined && data && typeof data === "object" && !Array.isArray(data) && data.error_code === undefined) {
      data.error_code = body.error_code
    }
    const messageOf = () => {
      for (const value of [body?.message, body?.msg, body?.desc, body?.error, body?.data?.message, body?.data?.msg, body?.data?.error_code]) if (pick(value)) return pick(value)
      return ""
    }
    if (!resp.ok) return { ok: false, data, message: sanitize(messageOf() || `HTTP ${resp.status}`), status: resp.status }
    if (opts.requireSuccess && body?.success !== true) {
      return { ok: false, data, message: sanitize(messageOf() || "未知错误"), status: resp.status }
    }
    if (isBody && body.success === false) return { ok: false, data, message: sanitize(messageOf() || "平台拒绝了这次请求"), status: resp.status }
    return { ok: true, data: body?.data ?? body ?? {}, message: sanitize(isBody && body.message != null ? String(body.message) : ""), status: resp.status }
  }
}
