import { CATALOG_TIMEOUT_MS, DEFAULT_MODELS, ENV_HEADERS, FALLBACK, MODEL_BASE, isObject, normalizeBase, pick, warnWith } from "./config.mjs"

const globalFlight = new Map()
const localFlights = new WeakMap()
const MODALITIES = ["text", "image", "audio", "video", "pdf"]
const uniqueStrings = (value) => (Array.isArray(value) ? [...new Set(value.filter((v) => typeof v === "string").map((v) => v.trim()).filter(Boolean))] : [])
const flagsOf = (mods) => Object.fromEntries(MODALITIES.map((m) => [m, mods.includes(m)]))

export function mapUpstreamCapabilities(entry) {
  const up = isObject(entry?.capabilities) ? entry.capabilities : {}
  const input = uniqueStrings(up.input_modalities), output = uniqueStrings(up.output_modalities)
  const inputModalities = input.length ? input : ["text"], outputModalities = output.length ? output : ["text"]
  const vision = up.vision === true || entry?.vision === true || entry?.supportsImage === true || inputModalities.includes("image")
  if (vision && !inputModalities.includes("image")) inputModalities.push("image")
  return {
    vision, toolcall: up.function_calling !== false && entry?.function_calling !== false, reasoning: up.reasoning === true,
    inputModalities, outputModalities, input: flagsOf(inputModalities), output: flagsOf(outputModalities),
  }
}

function toModel(provider, entry) {
  const prior = provider?.models?.[entry.id] ?? {}, up = mapUpstreamCapabilities(entry)
  return {
    ...prior,
    id: entry.id,
    name: entry.name || prior.name || entry.id,
    limit: { context: entry.contextWindow || prior?.limit?.context || 0, output: entry.maxTokens || prior?.limit?.output || 0 },
    capabilities: {
      ...(prior.capabilities ?? {}), toolcall: up.toolcall,
      reasoning: typeof entry?.capabilities?.reasoning === "boolean" ? entry.capabilities.reasoning : true,
      input: up.input, output: up.output,
    },
    modalities: { input: up.inputModalities, output: up.outputModalities }, attachment: up.vision, supportsImage: up.vision,
  }
}

export const toMagpieModels = (provider, entries) => Object.fromEntries(entries.map((entry) => [entry.id, toModel(provider, entry)]))
const fellBackOf = (models) => Object.assign({ ...models }, { [FALLBACK]: true })

async function fetchCatalog({ base, llmToken, fetchImpl, log, signal }) {
  const warn = warnWith(log)
  const headers = new Headers(ENV_HEADERS)
  headers.set("Authorization", `Bearer ${llmToken}`)
  let resp
  try {
    resp = await fetchImpl(`${base}/models`, { method: "GET", headers, signal: signal ?? AbortSignal.timeout(CATALOG_TIMEOUT_MS) })
  } catch (e) {
    warn(`quwork-plus: 读取模型目录失败：${String(e?.message ?? e).slice(0, 160)}`)
    return null
  }
  if (!resp?.ok) {
    warn(`quwork-plus: 模型目录返回 HTTP ${resp?.status}，改用静态目录`)
    return null
  }
  const body = await resp.json().catch(() => null)
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  const byId = new Map()
  for (const src of list) {
    if (!isObject(src)) continue
    const id = pick(src.id)
    if (!id || byId.has(id)) continue
    const entry = { id, name: String(src.name ?? "") || id, contextWindow: Number(src.context_window ?? src.contextWindow) || 0, maxTokens: Number(src.max_tokens ?? src.maxTokens) || 0 }
    if (isObject(src.capabilities)) entry.capabilities = src.capabilities
    for (const key of ["supportsImage", "vision", "function_calling"]) if (typeof src[key] === "boolean") entry[key] = src[key]
    byId.set(id, entry)
  }
  return byId.size ? [...byId.values()] : null
}

export function createCatalog({ store, directory, base, fetchImpl, log, now }) {
  const root = normalizeBase(base, MODEL_BASE)
  const warn = warnWith(log)
  if (!localFlights.has(store)) localFlights.set(store, new Map())
  const localFlight = localFlights.get(store)
  const cachedList = () => {
    const table = store.read("models-cache", {}), entry = isObject(table) ? table[root] : null
    return entry && Array.isArray(entry.list) && entry.list.length > 0 ? entry.list : null
  }
  const writeCache = (list) => {
    const raw = store.read("models-cache", {}), table = isObject(raw) ? raw : {}
    table[root] = { at: now(), list }
    return store.write("models-cache", table)
  }
  function loadOnce(llmToken) {
    const scoped = directory ? `${directory}::${root}` : "", bucket = scoped ? globalFlight : localFlight, key = scoped || root
    if (bucket.has(key)) return bucket.get(key)
    const task = (async () => {
      const live = await fetchCatalog({ base: root, llmToken, fetchImpl, log })
      if (live?.length) writeCache(live)
      return live?.length ? live : null
    })().finally(() => bucket.delete(key))
    bucket.set(key, task)
    return task
  }

  async function models(provider = {}, ctx = {}) {
    const auth = ctx?.auth, llmToken = pick(auth?.llmToken) || pick(auth?.access)
    if (!llmToken) return fellBackOf(toMagpieModels(provider, DEFAULT_MODELS))
    const cached = cachedList()
    if (cached) return toMagpieModels(provider, cached)
    try {
      const live = await loadOnce(llmToken)
      return live ? toMagpieModels(provider, live) : fellBackOf(toMagpieModels(provider, DEFAULT_MODELS))
    } catch (e) {
      warn(`quwork-plus: 读取模型目录异常，使用静态目录：${String(e?.message ?? e).slice(0, 160)}`)
      return fellBackOf(toMagpieModels(provider, DEFAULT_MODELS))
    }
  }

  async function refreshModels(auth) {
    const llmToken = pick(auth?.llmToken) || pick(auth?.access)
    if (!llmToken) return { ok: false, message: "缺少 llmToken，无法刷新模型目录" }
    try {
      const live = await fetchCatalog({ base: root, llmToken, fetchImpl, log })
      if (!live?.length) return { ok: false, message: "没有读到模型目录，缓存保持不变" }
      const written = writeCache(live)
      return { ok: true, count: live.length, message: written ? `已刷新 ${live.length} 个模型` : `已读取 ${live.length} 个模型（缓存未写入）` }
    } catch (e) {
      return { ok: false, message: `刷新模型目录失败：${String(e?.message ?? e).slice(0, 160)}` }
    }
  }

  return { models, refreshModels }
}
