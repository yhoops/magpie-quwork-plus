import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { ID, accountIdOf, expiresToSec, isObject, pick } from "./config.mjs"

let tmpSeq = 0
const tmpFileOf = (file) => `${file}.tmp-${process.pid}-${Date.now()}-${++tmpSeq}`
export const isMine = (key) => key === ID || String(key).startsWith(`${ID}#`)

function normalizeEntry(key, raw) {
  const entry = isObject(raw) ? raw : {}
  const meta = isObject(entry.metadata) ? entry.metadata : {}
  const llmToken = pick(entry.llmToken) || pick(entry.access)
  const phone = pick(entry.phone) || pick(meta.phone) || pick(meta.nickname)
  const uid = pick(entry.uid) || pick(meta.uid)
  return {
    ...entry, key, llmToken, phone, uid,
    token: pick(entry.token) || pick(entry.refresh) || pick(meta.token),
    expire: expiresToSec(entry.expire) || expiresToSec(entry.expires),
    accountId: pick(entry.accountId) || accountIdOf({ phone, uid, llmToken }) || key,
  }
}

function nextKey(all) {
  if (!all[ID]) return ID
  for (let i = 1; i < 10_000; i += 1) if (!all[`${ID}#${i}`]) return `${ID}#${i}`
  return `${ID}#${Date.now()}`
}

export function createStore(directory) {
  const dir = pick(directory)
  const authFile = () => join(dir, "plugin-auth.json")
  const dataFile = (name) => join(dir, `quwork-plus-${name}.json`)

  function readAll() {
    if (!dir) return {}
    try {
      const parsed = JSON.parse(readFileSync(authFile(), "utf8"))
      return isObject(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  function writeAtomic(file, value, opts) {
    const tmp = tmpFileOf(file)
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, opts)
      renameSync(tmp, file)
      return true
    } catch {
      try { unlinkSync(tmp) } catch { /* nothing to clean */ }
      return false
    }
  }

  function list() {
    return Object.entries(readAll()).filter(([key]) => isMine(key)).map(([key, value]) => normalizeEntry(key, value))
  }

  function put(input = {}) {
    const meta = isObject(input.metadata) ? input.metadata : {}
    const llmToken = pick(input.llmToken) || pick(input.llm_token) || pick(input.access)
    if (!llmToken) throw new Error("缺少 llmToken")
    const fresh = {
      token: pick(input.token) || pick(input.refresh) || pick(meta.token),
      phone: pick(input.phone) || pick(meta.phone) || pick(meta.nickname),
      uid: pick(input.uid) || pick(meta.uid), expire: expiresToSec(input.expire) || expiresToSec(input.expires),
    }
    const accountIdIn = pick(input.accountId), all = readAll()
    let hit = null
    for (const [key, value] of Object.entries(all)) {
      if (!isMine(key)) continue
      const v = normalizeEntry(key, value)
      if ((fresh.uid && v.uid === fresh.uid) || v.llmToken === llmToken) {
        hit = key
        break
      }
    }
    const key = hit ?? nextKey(all), rawPrev = isObject(all[key]) ? all[key] : {}, prev = normalizeEntry(key, rawPrev)
    const token = fresh.token || prev.token, expire = fresh.expire || prev.expire, uid = fresh.uid || prev.uid, phone = fresh.phone || prev.phone
    const prevId = pick(prev.accountId)
    const fallback = !prevId || prevId.startsWith("llm_token:") || prevId === "quwork-account"
    const strongIn = accountIdIn && !accountIdIn.startsWith("llm_token:") && accountIdIn !== "quwork-account"
    const entry = { ...rawPrev, type: "oauth", access: llmToken, llmToken, accountId: fallback ? (strongIn ? accountIdIn : accountIdOf({ phone, uid, llmToken })) : prevId }
    delete entry.refresh
    delete entry.expires
    for (const [field, value] of Object.entries({ token, expire, uid, phone })) {
      if (value) entry[field] = value
      else delete entry[field]
    }
    for (const k of Object.keys(entry)) if (entry[k] === undefined || entry[k] === null || entry[k] === "") delete entry[k]
    all[key] = entry
    if (dir && !writeAtomic(authFile(), all, { mode: 0o600 })) throw new Error("无法写入 plugin-auth.json")
    return key
  }

  function remove(keys) {
    const wanted = new Set((Array.isArray(keys) ? keys : [keys]).map(String))
    if (!wanted.size || !dir) return 0
    const all = readAll()
    let removed = 0
    for (const key of wanted) {
      if (isMine(key) && Object.prototype.hasOwnProperty.call(all, key)) {
        delete all[key]
        removed += 1
      }
    }
    if (removed && !writeAtomic(authFile(), all, { mode: 0o600 })) throw new Error("无法写入 plugin-auth.json，账号未删除")
    return removed
  }

  const read = (name, fallback) => {
    if (!dir) return fallback
    try { return JSON.parse(readFileSync(dataFile(name), "utf8")) ?? fallback } catch { return fallback }
  }
  const write = (name, value) => (dir ? writeAtomic(dataFile(name), value) : false)

  function updateToken(llmToken, nextToken, expire) {
    const want = pick(llmToken)
    if (!want) return { ok: false, reason: "missing-llmToken" }
    if (!pick(nextToken)) return { ok: false, reason: "missing-token" }
    const all = readAll()
    for (const [key, value] of Object.entries(all)) {
      if (!isMine(key) || normalizeEntry(key, value).llmToken !== want) continue
      all[key] = { ...(isObject(value) ? value : {}), token: pick(nextToken), ...(expire !== undefined ? { expire: Number(expire) } : {}) }
      if (!writeAtomic(authFile(), all, { mode: 0o600 })) return { ok: false, reason: "write-failed" }
      return { ok: true, key }
    }
    return { ok: false, reason: "not-found" }
  }

  return { directory: dir, list, put, remove, read, write, updateToken, readAll }
}
