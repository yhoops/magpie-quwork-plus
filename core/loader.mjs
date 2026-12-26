import { ENV_HEADERS, MODEL_BASE, clientUserAgent, isObject, normalizeBase, pick, shapeBody } from "./config.mjs"

export function isChatUrl(rawUrl) {
  try {
    return new URL(rawUrl).pathname.replace(/\/+$/, "").endsWith("/chat/completions")
  } catch {
    return String(rawUrl).includes("/chat/completions")
  }
}

function shapeBodyString(raw) {
  try {
    const parsed = JSON.parse(raw)
    return isObject(parsed) ? JSON.stringify(shapeBody(parsed)) : raw
  } catch { return raw }
}

export function createLoader({ modelBaseUrl, fetchImpl, log, refresh, bodyMode, userAgent } = {}) {
  const base = normalizeBase(modelBaseUrl, MODEL_BASE)
  const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args))
  const mode = pick(bodyMode) || "client-shape"
  const ua = pick(userAgent) || clientUserAgent()

  return async function loader(getAuth) {
    const auth = await getAuth()
    if (!auth?.access && !auth?.llmToken) return {}
    const llmToken = pick(auth.llmToken) || pick(auth.access)

    async function proxyFetch(input, init = {}) {
      const isRequest = typeof Request !== "undefined" && input instanceof Request
      const rawUrl = isRequest ? input.url : input instanceof URL ? input.href : String(input)
      const chat = isChatUrl(rawUrl)
      const next = { ...init }
      const headers = new Headers(init.headers !== undefined ? init.headers : isRequest ? input.headers : undefined)
      let body = init.body
      if (isRequest) {
        if (next.method === undefined) next.method = input.method
        if (next.signal === undefined && input.signal) next.signal = input.signal
        if (body === undefined && input.body !== null) {
          try { body = await input.clone().text() } catch { /* unreadable request body stays absent */ }
        }
      }
      if (body !== undefined) next.body = body
      let target = rawUrl
      if (chat) {
        target = `${base}/chat/completions`
        headers.set("Authorization", `Bearer ${llmToken}`)
        if (!headers.get("Content-Type")) headers.set("Content-Type", "application/json")
        for (const [k, v] of Object.entries(ENV_HEADERS)) if (!headers.has(k)) headers.set(k, v)
        if (!headers.has("User-Agent")) headers.set("User-Agent", ua)
        if (mode !== "passthrough" && typeof next.body === "string" && next.body) next.body = shapeBodyString(next.body)
      }
      next.headers = headers
      const resp = await doFetch(target, next)
      if (chat && typeof refresh === "function") {
        try { const pending = refresh(auth); if (pending?.catch) pending.catch(() => {}) } catch { /* renewal is best effort */ }
      }
      return resp
    }

    return { baseURL: base, apiKey: llmToken, llmToken, headers: { ...ENV_HEADERS }, fetch: proxyFetch }
  }
}
