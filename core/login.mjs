import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { ID, IMPORT_MOST, PLATFORM_BASE, WEB_LOGIN_URL, isObject, pick, warnWith } from "./config.mjs"
import { pollForNewCredential } from "./browser.mjs"
import { collectImport, resultOfRow } from "./importer.mjs"
import { makePlatform } from "./http.mjs"

export const PHONE_RE = /^1[3-9]\d{9}$/
export const CODE_RE = /^\d{4,8}$/
export const PASTE_LABEL = "从文件导入（粘贴 JSON / NDJSON）"
const LLM_PROMPT = { type: "password", key: "llmToken", message: "llm_token（sk- 开头，用于调模型）", placeholder: "sk-..." }
const PLATFORM_PROMPT = { type: "password", key: "token", message: "平台 token（可选，用于显示积分与续期）", placeholder: "留空则只调模型" }

export function deviceIdentifierFrom(sources = {}) {
  const usable = (v) => {
    const hex = pick(v).replace(/[-{}\s]/g, "").toLowerCase()
    return Boolean(hex) && !/^0+$/.test(hex) && !/^f+$/.test(hex)
  }
  const parts = ["smbiosUuid", "machineGuid"].filter((k) => usable(sources[k])).map((k) => pick(sources[k]).toLowerCase())
  const joined = parts.length ? parts.join("|") : String(sources.fallbackSeed ?? "no-source")
  return createHash("sha256").update(`quwork-sha256-v1:${joined}`).digest("hex")
}

export const isRateLimited = (text) => /过于频繁|太频繁|稍后再试|too many/i.test(String(text ?? ""))
export const isCodeError = (text) => /验证码错误|验证码.*过期|code.*invalid/i.test(String(text ?? ""))

export function errorOf(body, status = 0) {
  for (const value of [body?.message, body?.msg, body?.desc, body?.error, body?.data?.message, body?.data?.msg]) {
    if (pick(value)) return pick(value)
  }
  return status ? `HTTP ${status}` : "未知错误"
}

const transportOf = (opts) => opts.platform ?? makePlatform({ platformBaseUrl: opts.platformBaseUrl, fetchImpl: opts.fetchImpl })

export async function sendVerifyCode(opts) {
  const r = await transportOf(opts)("/api/sendVerifyCode", {
    method: "POST",
    version: false,
    requireSuccess: true,
    formBody: { phone: String(opts.phone ?? ""), type: "login" },
    signal: opts.signal,
  })
  if (r.ok) return { ok: true }
  return { ok: false, error: r.status === 0 ? `发送验证码失败：${r.message}` : r.message, rateLimited: isRateLimited(r.message) }
}

export async function loginWithCode(opts) {
  const payload = { phone: String(opts.phone ?? ""), verification_code: String(opts.code ?? ""), platform: "qurvis", device_identifier: String(opts.deviceIdentifier ?? ""), device_uuid: "" }
  const r = await transportOf(opts)("/api/user/client/login", { method: "POST", version: false, requireSuccess: true, body: payload, signal: opts.signal })
  if (!r.ok) return { ok: false, error: r.status === 0 ? `登录失败：${r.message}` : r.message }
  const d = isObject(r.data) ? r.data : {}
  return { ok: true, token: pick(d.token), llmToken: pick(d.llm_token), expire: Number(d.expire) || 0, user: isObject(d.user) ? d.user : {} }
}

export function makeOpenExternal({ platform, spawnImpl, log } = {}) {
  const warn = warnWith(log)
  const plat = String(platform ?? globalThis.process?.platform ?? "win32")
  const doSpawn = typeof spawnImpl === "function" ? spawnImpl : spawn
  return function openExternal(url) {
    const target = pick(url)
    if (!target) return Promise.resolve(false)
    const [cmd, argv] = plat === "win32" ? ["cmd", ["/c", "start", "", target]] : plat === "darwin" ? ["open", [target]] : ["xdg-open", [target]]
    const fail = (e) => (warn(`quwork-plus: 打开浏览器失败（${String(e?.message ?? e).slice(0, 120)}），请手动打开 ${target}`), false)
    return new Promise((resolve) => {
      try {
        const child = doSpawn(cmd, argv, { detached: true, stdio: "ignore" })
        child?.on?.("error", (e) => resolve(fail(e)))
        child?.unref?.()
        resolve(true)
      } catch (e) {
        resolve(fail(e))
      }
    })
  }
}

const authBodyOf = (result) => {
  const { type: _t, provider: _p, refresh, access, expires, ...extra } = result ?? {}
  return { type: "oauth", refresh, access, expires, ...extra }
}

function nextAccountKey(provider, taken) {
  for (let i = 1; i < 100_000; i += 1) {
    const key = `${provider}#${i}`
    if (!taken.has(key)) return taken.add(key), key
  }
  const key = `${provider}#${Date.now()}`
  return taken.add(key), key
}

async function importPasted({ text, client, provider, store, log }) {
  const existing = new Map((store ? store.list() : []).filter((a) => a.llmToken).map((a) => [a.llmToken, a.key]))
  let results
  try {
    results = await collectImport([text], { existing, log })
  } catch (e) {
    return { type: "failed", error: `导入失败：${String(e?.message ?? e)}` }
  }
  const successes = results.filter((r) => r?.type === "success")
  const skipped = results.filter((r) => r?.type !== "success").map((f) => pick(f?.error)).filter(Boolean)
  if (!successes.length) return { type: "failed", error: skipped.join("；") || "没从粘贴的内容里认出账号（需要含 llmToken 的 JSON）" }
  const written = [], errors = []
  if (typeof client?.auth?.set !== "function") {
    if (successes.length > 1) errors.push(`当前宿主缺少 client.auth.set，只导入了第 1 条（其余 ${successes.length - 1} 条未写入）`)
  } else {
    const taken = new Set(store ? store.list().map((a) => a.key) : [])
    for (const [index, result] of successes.entries()) {
      const key = nextAccountKey(provider, taken)
      try {
        await client.auth.set({ path: { id: key }, body: authBodyOf(result) })
        written.push(key)
      } catch (e) {
        errors.push(`第 ${index + 1} 条：写入失败（${String(e?.message ?? e)}）`)
      }
    }
  }
  const message = [
    `已导入 ${written.length > 0 ? written.length : 1} 个账号`,
    skipped.length ? `跳过 ${skipped.length} 条（${skipped.slice(0, 3).join("；")}）` : "",
    errors.length ? errors.slice(0, 3).join("；") : "",
  ].filter(Boolean).join("；")
  try { client?.tui?.showToast?.({ title: PASTE_LABEL, message, variant: skipped.length || errors.length ? "warning" : "info" }) } catch { /* toast is optional */ }
  warnWith(log)(`${ID}: ${message}`)
  return successes[0]
}

export function createMethods(deps) {
  const { store, platformBaseUrl = PLATFORM_BASE, fetchImpl, log, defaults = {} } = deps
  return function methods(callOpts = {}) {
    const o = { ...defaults }
    for (const [k, v] of Object.entries(callOpts)) if (v !== undefined) o[k] = v
    const warn = warnWith(log)
    const platform = String(o.platform ?? globalThis.process?.platform ?? "win32")
    const loginUrl = pick(o.loginUrl) || WEB_LOGIN_URL
    const pollMs = Number.isFinite(o.pollMs) ? o.pollMs : 180_000
    const explicitInterval = Number.isFinite(o.pollIntervalMs) && o.pollIntervalMs > 0 ? o.pollIntervalMs : null
    const client = o.client, provider = pick(o.provider) || ID
    const deviceId = typeof o.deviceId === "function" ? o.deviceId : () => deviceIdentifierFrom()
    const transport = deps.platform ?? makePlatform({ platformBaseUrl, fetchImpl })
    const intervalOf = () => {
      if (explicitInterval !== null) return explicitInterval
      try {
        return o.option?.("pollfaster") === true ? 1000 : 3000
      } catch {
        return 3000
      }
    }
    const persist = (r, phone, uid) => {
      if (!store) return
      try {
        store.put({ llmToken: r.llmToken, token: r.token || undefined, expire: r.expire || undefined, phone: phone || undefined, uid: uid || phone || undefined })
      } catch (e) {
        warn(`quwork-plus: 保存凭据失败（登录仍然成功）：${String(e?.message ?? e).slice(0, 160)}`)
      }
    }
    const successOf = (r, hint, extra = {}) => {
      const result = resultOfRow({ llmToken: r.llmToken, token: r.token, expire: r.expire, phone: extra.phone ?? hint ?? "", uid: extra.uid ?? "" })
      if (!result.expires) delete result.expires
      return result
    }

    let latestSession = null
    async function completeSms(session, code) {
      if (!session || session.used) return { type: "failed", error: "登录会话已失效，请重新发起" }
      const value = pick(code)
      if (!CODE_RE.test(value)) return { type: "failed", error: "验证码格式不对（4~8 位数字）" }
      const r = await loginWithCode({ platform: transport, phone: session.phone, code: value, deviceIdentifier: session.deviceIdentifier })
      if (!r.ok) return { type: "failed", error: isCodeError(r.error) ? `验证码错误或已过期：${r.error}` : r.error }
      if (!r.llmToken) return { type: "failed", error: "登录成功但没有 llm_token，请改用「浏览器登录」" }
      session.used = true
      if (latestSession === session) latestSession = null
      const uid = pick(r.user?.id ?? r.user?.uid)
      persist(r, session.phone, uid)
      return successOf(r, session.phone, { uid, phone: session.phone })
    }
    const smsMethod = {
      type: "oauth", label: "手机号 + 短信验证码", labels: { en: "phone + SMS code" },
      callback: (code) => (latestSession ? completeSms(latestSession, code) : Promise.resolve({ type: "failed", error: "登录会话已失效，请重新发起" })),
      prompts: [{ type: "text", key: "phone", message: "手机号（中国大陆 11 位）", placeholder: "13800000000", validate: (v) => (PHONE_RE.test(pick(v)) ? null : "手机号格式不对") }],
      async authorize(inputs = {}, ctx = {}) {
        const phone = pick(inputs?.phone)
        if (!PHONE_RE.test(phone)) return { type: "failed", error: "手机号格式不对" }
        const sent = await sendVerifyCode({ platform: transport, phone, signal: ctx?.signal })
        if (!sent.ok) return { type: "failed", error: `发送验证码失败：${sent.error}${sent.rateLimited ? "（稍后再试）" : ""}` }
        const session = { phone, deviceIdentifier: deviceId(), used: false }
        latestSession = session
        return { method: "code", callback: (code) => completeSms(session, code), instructions: `验证码已发送到 ${phone}` }
      },
    }

    async function browserCallback(_input, ctx = {}) {
      if (platform !== "win32") return { type: "failed", error: "自动抓取只支持 Windows；Linux 请用短信验证码或粘贴 llm_token。" }
      let baseline = {}
      try {
        baseline = o.readLocal?.() ?? {}
      } catch {
        baseline = {}
      }
      const polled = await pollForNewCredential({ readLocal: o.readLocal, baseline, signal: ctx?.signal, pollMs, pollIntervalMs: intervalOf(), sleep: o.sleep, now: o.now })
      if (!polled.ok) return { type: "failed", error: polled.error }
      const local = polled.cred
      const r = { llmToken: local.llmToken, token: local.token ?? "", expire: local.expire ?? 0 }
      const uid = pick(local.uid), phone = pick(local.phone)
      persist(r, phone, uid)
      return successOf(r, phone, { uid, phone })
    }

    const browserMethod = {
      type: "oauth", label: "打开浏览器登录（自动抓取）", labels: { en: "open quwork.cn in a browser and capture the token" },
      callback: browserCallback,
      async authorize() {
        if (platform !== "win32") return { type: "failed", error: "「浏览器/客户端自动抓取」只支持 Windows（依赖本机客户端写入凭据）。Linux 请用「手机号 + 短信验证码」「粘贴 llm_token」或「从文件导入」。" }
        try {
          await o.openExternal(loginUrl)
        } catch (e) {
          warn(`quwork-plus: 打开浏览器失败（${String(e?.message ?? e).slice(0, 120)}）`)
        }
        return { url: loginUrl, method: "other", callback: browserCallback, instructions: "已在浏览器打开 quwork.cn，登录完成后这里会自动继续" }
      },
    }

    const pastes = [
      ["粘贴 llm_token", "paste llm_token", [LLM_PROMPT], false],
      ["粘贴 llm_token + 平台 token", "paste llm_token + platform token", [LLM_PROMPT, PLATFORM_PROMPT], true],
    ].map(([label, en, prompts, withToken]) => ({
      type: "oauth", label, labels: { en }, prompts,
      async authorize(inputs = {}) {
        const llmToken = pick(inputs?.llmToken)
        if (!llmToken) return { type: "failed", error: "缺少模型 token（llm_token）" }
        const token = withToken ? pick(inputs?.token) : ""
        persist({ llmToken, token, expire: 0 }, "")
        return successOf({ llmToken, token, expire: 0 }, "")
      },
    }))

    const importMethod = {
      type: "oauth", label: PASTE_LABEL, labels: { en: "import from text (JSON / NDJSON)" },
      get prompts() {
        return [{
          type: "text", key: "text", message: "账号内容（单对象 / 数组 / 每行一个对象的 NDJSON）",
          messages: { en: "account text (one object, an array, or an object per line)" },
          validate: (v) => (pick(v) ? null : "请粘贴账号内容（JSON / 数组 / NDJSON）"),
        }]
      },
      async authorize(inputs = {}) {
        const text = pick(inputs?.text)
        if (!text) return { type: "failed", error: "请粘贴账号内容（单对象 / 数组 / 每行一个对象的 NDJSON）" }
        return {
          url: "", opened: true, method: "auto",
          instructions: `正在导入账号…（单次最多 ${IMPORT_MOST} 条；导入后账号列表会自动刷新）`,
          callback: () => importPasted({ text, client, provider, store, log }),
        }
      },
    }
    return [smsMethod, browserMethod, ...pastes, importMethod]
  }
}
