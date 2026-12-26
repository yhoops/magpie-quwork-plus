import { ID, IMPORT_MOST, LEGACY_ID, accountIdOf, compact, expirationOf, isObject, pick, warnWith } from "./config.mjs"

class ImportError extends Error {}

function rowsOf(data) {
  if (Array.isArray(data)) return data
  if (typeof data === "string") return [{ llmToken: data }]
  if (!isObject(data)) throw new ImportError("需要 UTF-8 JSON（对象、数组或每行一个对象的 NDJSON）")
  if (!Array.isArray(data.accounts)) return [data]
  if (data.provider !== undefined && ![ID, LEGACY_ID].includes(pick(data.provider))) throw new ImportError("容器的 provider 与当前供应商不匹配")
  if (data.version !== undefined && data.version !== 1) throw new ImportError("容器的 version 必须为 1")
  return data.accounts
}

function slotsOf(text) {
  const cleaned = String(text ?? "").replace(/^\uFEFF/, "")
  if (!cleaned.trim()) throw new ImportError("文件是空的")
  let parsed, whole = true
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    whole = false
  }
  if (whole) return rowsOf(parsed).map((item) => ({ item }))
  const slots = []
  for (const raw of cleaned.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#") || line.startsWith("//")) continue
    try {
      const value = JSON.parse(line)
      for (const item of Array.isArray(value) ? value : [value]) slots.push({ item })
    } catch {
      slots.push({ error: "这一行不是合法的 JSON" })
    }
  }
  if (!slots.length) throw new ImportError("需要 UTF-8 JSON（对象、数组或每行一个对象的 NDJSON）；不支持裸日志")
  return slots
}

export function resultOfRow(row) {
  if (!isObject(row)) throw new ImportError("每一条都必须是 JSON 对象")
  const meta = isObject(row.metadata) ? row.metadata : {}
  const llmToken = pick(row.llmToken) || pick(row.llm_token) || pick(row.access)
  if (!llmToken) throw new ImportError("缺少 llmToken")
  const token = pick(row.token) || pick(row.refresh) || pick(meta.token)
  const uid = pick(row.uid) || pick(meta.uid)
  const hint = pick(row.accountId)
  const phone = pick(row.phone) || pick(meta.phone) || (uid || hint === llmToken ? "" : hint)
  return {
    type: "success", access: llmToken, refresh: token, expires: expirationOf(row.expire ?? row.expires),
    accountId: accountIdOf({ phone, uid, llmToken }), metadata: compact({ uid, phone, nickname: phone, token }),
  }
}

export async function collectImport(texts, opts = {}) {
  const warn = warnWith(opts.log)
  if (opts.signal?.aborted) return []
  const list = Array.isArray(texts) ? texts.filter((t) => typeof t === "string" && t.trim()) : []
  if (!list.length) return [{ type: "failed", error: "没有可导入的 JSON 文件" }]
  const entries = []
  for (const [fileIndex, text] of list.entries()) {
    const location = `文件 ${fileIndex + 1}`
    let slots
    try {
      slots = slotsOf(text)
    } catch (err) {
      entries.push({ failed: `${location}：${err instanceof ImportError ? err.message : "凭据校验失败"}` })
      continue
    }
    slots.forEach((slot, index) => {
      const where = `${location} 第 ${index + 1} 条`
      entries.push(slot.error ? { failed: `${where}：${slot.error}` } : { where, item: slot.item })
    })
  }
  const existing = opts.existing instanceof Map ? opts.existing : new Map()
  const batch = new Map(), results = []
  let successes = 0, unprocessed = 0
  for (let i = 0; i < entries.length; i += 1) {
    if (opts.signal?.aborted || successes >= IMPORT_MOST) { unprocessed = entries.length - i; break }
    const entry = entries[i]
    if (entry.failed) { results.push({ type: "failed", error: entry.failed }); continue }
    try {
      const result = resultOfRow(entry.item)
      const key = existing.get(result.access), seen = batch.get(result.access)
      if (key) throw new ImportError(`该 llmToken 已存在（key=${key}）`)
      if (seen) throw new ImportError(`该 llmToken 已存在（本批次第 ${seen} 条已导入）`)
      batch.set(result.access, i + 1)
      successes += 1
      results.push(result)
    } catch (err) {
      results.push({ type: "failed", error: `${entry.where}：${err instanceof ImportError ? err.message : "凭据校验失败"}` })
    }
  }
  if (opts.signal?.aborted) return results
  if (unprocessed > 0) {
    const error = `本次共 ${entries.length} 条，已处理 ${results.length} 条；还有 ${unprocessed} 条超出单次 ${IMPORT_MOST} 条上限，请再次选择同一文件继续导入（已导入的会被自动跳过）`
    results.push({ type: "failed", error })
  }
  if (!results.length) {
    warn(`${ID}: 导入没有认出任何账号`)
    return [{ type: "failed", error: "没从文件里认出账号（需要含 llmToken 的 JSON）" }]
  }
  return results
}
