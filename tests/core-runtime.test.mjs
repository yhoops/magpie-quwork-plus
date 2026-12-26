import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeRuntime, ID, DEFAULT_INVITE, DEFAULT_PORT, MODEL_BASE, PLATFORM_BASE } from "../core/runtime.mjs"
import { QuWorkPlusPlugin } from "../plugin.mjs"
import { windowsFromSelf, entitlementOf } from "../core/usage.mjs"
import { mapUpstreamCapabilities } from "../core/catalog.mjs"
import { parseSessionFromSqlite, yamlValue, readLocalCredential, readFromBrowserProfiles, browserProfileDirs, isNewCredential } from "../core/browser.mjs"
import { deviceIdentifierFrom } from "../core/login.mjs"
import { shapeBody, readJwtClaims, pastHalfLife } from "../core/config.mjs"

const quiet = { warn() {} }
const LLM = "sk-test-llm-token"
const PLATFORM_TOKEN = "pt-secret-platform-token"
const FALLBACK = Symbol.for("magpie.fellBack")

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "quwork-plus-core-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init, calls.length)
  }
  return { calls, fetchImpl }
}

function jwt(iat, exp) {
  const h = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")
  const p = Buffer.from(JSON.stringify({ iat, exp, sub: "core" })).toString("base64url")
  return `${h}.${p}.sig`
}

test("runtime exports and plugin shape", async () => {
  assert.equal(ID, "quwork-plus")
  assert.equal(DEFAULT_INVITE, "440597")
  assert.equal(DEFAULT_PORT, 4492)
  assert.equal(MODEL_BASE, "https://llm.quwork.cn/v1")
  assert.equal(PLATFORM_BASE, "https://llm.rrzu.com")

  const mod = await import("../plugin.mjs")
  assert.deepEqual(Object.keys(mod).sort(), ["QuWorkPlusPlugin", "QuWorkPlusWorkspace"])

  const p = await QuWorkPlusPlugin({}, { log: quiet })
  assert.equal(p.auth.provider, "quwork-plus")
  assert.ok(Array.isArray(p.auth.methods))
  assert.equal(p.auth.methods.length, 5)
  assert.equal(typeof p.provider.models, "function")
  assert.equal(p.provider.id, "quwork-plus")
  assert.equal(typeof p.auth.loader, "function")
  assert.equal(typeof p.auth.usage, "function")
  assert.equal(typeof p.auth.checkin, "function")
  assert.equal(typeof p.auth.import, "function")
  assert.ok(p.auth.importFrom.length > 0)
  assert.match(p.auth.icon, /^data:image\//)
  for (const o of p.auth.options) {
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
    assert.ok(o.label.length > 0 && o.label.length <= 60)
    assert.equal(typeof o.default, "boolean")
  }
  const cfg = { provider: { "quwork-plus": { name: "Mine", options: { keep: 1 } } } }
  const ret = p.config(cfg)
  assert.equal(ret, undefined)
  assert.equal(cfg.provider["quwork-plus"].name, "Mine")
  assert.equal(cfg.provider["quwork-plus"].baseURL, MODEL_BASE)
  assert.equal(cfg.provider["quwork-plus"].options.baseURL, MODEL_BASE)
  assert.equal(cfg.provider["quwork-plus"].options.keep, 1)
})

test("store only touches quwork-plus keys, merges empty fields and normalizes host variants", async (t) => {
  const dir = tempDir(t)
  const rt = makeRuntime({ directory: dir, log: quiet })
  assert.equal(rt.store.put({ llmToken: "sk-a" }), "quwork-plus")
  assert.equal(rt.store.put({ llmToken: "sk-b" }), "quwork-plus#1")
  assert.equal(rt.store.put({ llmToken: "sk-a", token: "pt-1" }), "quwork-plus")
  rt.store.put({ llmToken: "sk-a", token: "", phone: "13800000000" })
  assert.equal(rt.store.put({ llmToken: "sk-new", uid: "u-1" }), "quwork-plus#2")
  assert.equal(rt.store.put({ llmToken: "sk-newer", uid: "u-1" }), "quwork-plus#2")
  let acc = rt.store.list().find((a) => a.key === "quwork-plus#2")
  assert.equal(acc.llmToken, "sk-newer")
  assert.equal(acc.accountId, "u-1")
  acc = rt.store.list().find((a) => a.key === "quwork-plus")
  assert.equal(acc.token, "pt-1", "empty new token keeps old")
  assert.equal(acc.phone, "13800000000")
  assert.equal(acc.accountId, "13800000000")

  const authFile = join(dir, "plugin-auth.json")
  const raw = JSON.parse(readFileSync(authFile, "utf8"))
  raw.quwork = { type: "oauth", access: "upstream", llmToken: "upstream" }
  raw["quwork-plus#9"] = {
    type: "oauth",
    access: "sk-host",
    refresh: "pt-refresh",
    expires: 1800000000000,
    metadata: { uid: "u9", phone: "13900000009", nickname: "nick", token: "pt-meta" },
  }
  writeFileSync(authFile, JSON.stringify(raw))
  const host = rt.store.list().find((a) => a.key === "quwork-plus#9")
  assert.equal(host.llmToken, "sk-host")
  assert.equal(host.token, "pt-refresh")
  assert.equal(host.expire, 1800000000)
  assert.equal(host.phone, "13900000009")
  assert.equal(host.uid, "u9")
  assert.equal(host.accountId, "13900000009")
  assert.equal(rt.store.list().some((a) => a.key === "quwork"), false)

  assert.equal(rt.store.remove(["quwork", "quwork-plus#9", "missing"]), 1)
  const after = JSON.parse(readFileSync(authFile, "utf8"))
  assert.ok(after.quwork, "upstream quwork account untouched")
  assert.equal(after["quwork-plus#9"], undefined)
})

test("store.read/write files, corrupt fallback, atomic and no-directory safety", (t) => {
  const dir = tempDir(t)
  const rt = makeRuntime({ directory: dir, log: quiet })
  assert.deepEqual(rt.store.read("cache", { fallback: true }), { fallback: true })
  assert.equal(rt.store.write("cache", { a: 1 }), true)
  assert.ok(existsSync(join(dir, "quwork-plus-cache.json")))
  assert.deepEqual(rt.store.read("cache", {}), { a: 1 })
  writeFileSync(join(dir, "quwork-plus-cache.json"), "{broken")
  assert.deepEqual(rt.store.read("cache", { ok: false }), { ok: false })
  assert.equal(rt.store.write("nested", { x: [1, 2] }), true)
  assert.deepEqual(rt.store.read("nested", null), { x: [1, 2] })

  const bare = makeRuntime({ log: quiet })
  assert.deepEqual(bare.store.read("cache", { d: 1 }), { d: 1 })
  assert.equal(bare.store.write("cache", { a: 1 }), false)
  assert.equal(bare.store.put({ llmToken: "sk-bare" }), "quwork-plus")
  assert.equal(bare.store.list().length, 0)
  assert.equal(bare.store.remove(["quwork-plus"]), 0)
})

test("importAccounts shapes, containers, dedupe, expiry, cap and read-only", async (t) => {
  const dir = tempDir(t)
  const rt = makeRuntime({ directory: dir, log: quiet })
  rt.store.put({ llmToken: "sk-existing" })
  const authFile = join(dir, "plugin-auth.json")
  const raw = JSON.parse(readFileSync(authFile, "utf8"))
  raw.quwork = { type: "oauth", access: "sk-upstream", llmToken: "sk-upstream" }
  writeFileSync(authFile, JSON.stringify(raw))
  const before = readFileSync(authFile, "utf8")

  const single = await rt.importAccounts([JSON.stringify({ llmToken: "sk-one", token: "pt", expire: 1797702136, phone: "13800000000" })])
  assert.equal(single.length, 1)
  assert.equal(single[0].type, "success")
  assert.equal(single[0].access, "sk-one")
  assert.equal(single[0].refresh, "pt")
  assert.equal(single[0].expires, 1797702136000)
  assert.equal(single[0].accountId, "13800000000")
  assert.equal(single[0].metadata.token, "pt")

  const bare = await rt.importAccounts([JSON.stringify("sk-bare-string")])
  assert.equal(bare[0].access, "sk-bare-string")
  assert.equal(bare[0].accountId, "llm_token:sk-bare-")
  assert.deepEqual(bare[0].metadata, {})
  assert.equal(bare[0].refresh, "")
  assert.equal(bare[0].expires, 0)

  const container = await rt.importAccounts([JSON.stringify({ provider: "quwork", version: 1, accounts: [{ llmToken: "sk-c1" }] })])
  assert.equal(container[0].type, "success")
  const badVersion = await rt.importAccounts([JSON.stringify({ provider: "quwork-plus", version: 2, accounts: [] })])
  assert.equal(badVersion[0].type, "failed")
  const badProvider = await rt.importAccounts([JSON.stringify({ provider: "other", version: 1, accounts: [{ llmToken: "x" }] })])
  assert.equal(badProvider[0].type, "failed")

  const nd = await rt.importAccounts([[JSON.stringify({ llmToken: "sk-n1" }), "not json", JSON.stringify({ llmToken: "sk-n2" })].join("\n")])
  assert.deepEqual(nd.map((r) => r.type), ["success", "failed", "success"])
  assert.match(nd[1].error, /文件 1 第 2 条/)
  assert.match(nd[1].error, /不是合法的 JSON/)

  const missing = await rt.importAccounts([JSON.stringify([{ access: "   ", phone: "138" }, { llm_token: "" }])])
  assert.equal(missing.every((r) => r.type === "failed" && /缺少 llmToken/.test(r.error)), true)

  const dups = await rt.importAccounts([JSON.stringify([{ llmToken: "sk-existing" }, { llmToken: "sk-upstream" }, { llmToken: "sk-upstream" }, { llmToken: "sk-new" }])])
  assert.deepEqual(dups.map((r) => r.type), ["failed", "success", "failed", "success"])
  assert.match(dups[0].error, /key=quwork-plus/)
  assert.match(dups[2].error, /本批次/)

  const many = Array.from({ length: 105 }, (_, i) => ({ llmToken: `sk-cap-${i}` }))
  const capped = await rt.importAccounts([JSON.stringify(many)])
  assert.equal(capped.filter((r) => r.type === "success").length, 100)
  const notice = capped.at(-1)
  assert.equal(notice.type, "failed")
  assert.match(notice.error, /还有 5 条/)
  assert.match(notice.error, /100 条上限/)

  assert.equal(readFileSync(authFile, "utf8"), before, "import is read-only")
  assert.equal(rt.store.list().length, 1)

  const aborted = new AbortController()
  aborted.abort()
  assert.deepEqual(await rt.importAccounts([JSON.stringify({ llmToken: "sk-x" })], { signal: aborted.signal }), [])
})

test("platform headers, version grouping, rawBody, error_code and token redaction", async (t) => {
  const { calls, fetchImpl } = fakeFetch(async (url, init) => {
    if (url.endsWith("/raw")) return Response.json({ success: true, data: { echo: init.body } })
    if (url.endsWith("/form")) return Response.json({ success: true, data: { echo: init.body } })
    if (url.endsWith("/tops")) return Response.json({ success: false, data: {}, error_code: "top_code", message: "top failed" })
    if (url.endsWith("/biz")) return Response.json({ success: false, data: { error_code: "wechat_bind_required" }, message: "need wechat" })
    if (url.endsWith("/http")) return new Response("no", { status: 401 })
    if (url.endsWith("/net")) throw new Error(`boom ${PLATFORM_TOKEN}`)
    return Response.json({ success: true, data: { ok: 1 }, message: "done" })
  })
  const rt = makeRuntime({ directory: "", platformBaseUrl: "https://platform.test", fetchImpl, log: quiet })

  const ok = await rt.platform("/api/x", { token: PLATFORM_TOKEN })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.data, { ok: 1 })
  assert.equal(ok.status, 200)
  let h = new Headers(calls[0].init.headers)
  assert.equal(h.get("authorization"), `Bearer ${PLATFORM_TOKEN}`)
  assert.equal(h.get("x-qurwork-env"), "prod")
  assert.equal(h.get("x-qurwork-version"), "1.7.5")

  await rt.platform("/api/y", { token: PLATFORM_TOKEN, version: false })
  h = new Headers(calls[1].init.headers)
  assert.equal(h.get("x-qurwork-env"), null)
  assert.equal(h.get("x-qurwork-version"), null)
  assert.equal(h.get("authorization"), `Bearer ${PLATFORM_TOKEN}`)

  const raw = '{"order_id":9223372036854775807}'
  const rawRes = await rt.platform("/raw", { token: "t", method: "POST", rawBody: raw, body: { ignored: true } })
  assert.equal(rawRes.ok, true)
  assert.equal(calls[2].init.body, raw)
  assert.equal(new Headers(calls[2].init.headers).get("content-type"), "application/json")
  assert.equal(rawRes.data.echo, raw)

  const formRes = await rt.platform("/form", { method: "POST", formBody: { phone: "13800000000", type: "login" } })
  assert.equal(formRes.ok, true)
  assert.equal(calls[3].init.body, "phone=13800000000&type=login")
  assert.match(new Headers(calls[3].init.headers).get("content-type"), /application\/x-www-form-urlencoded/)

  const topError = await rt.platform("/tops", { token: "t" })
  assert.equal(topError.ok, false)
  assert.equal(topError.data.error_code, "top_code")

  const biz = await rt.platform("/biz", { token: PLATFORM_TOKEN })
  assert.equal(biz.ok, false)
  assert.equal(biz.data.error_code, "wechat_bind_required")
  assert.equal(biz.message, "need wechat")

  const http = await rt.platform("/http", { token: "short-token-value" })
  assert.equal(http.ok, false)
  assert.equal(http.status, 401)

  const net = await rt.platform("/net", { token: PLATFORM_TOKEN })
  assert.equal(net.ok, false)
  assert.equal(net.status, 0)
  assert.equal(net.message.includes(PLATFORM_TOKEN), false)
  assert.match(net.message, /boom/)
})

test("models cache, single-flight, failure fallback, duplicate first-wins and capabilities", async (t) => {
  const dir = tempDir(t)
  let calls = 0
  const live = {
    data: [
      { id: "m-dup", name: "first", context_window: 100, max_tokens: 10, capabilities: { vision: true } },
      { id: "m-dup", name: "second", context_window: 999, max_tokens: 99 },
      { id: "m-bare", name: "Bare" },
      { id: "m-tool", capabilities: { function_calling: false, reasoning: false, input_modalities: ["text", "voice"], output_modalities: [] } },
    ],
  }
  const rt = makeRuntime({
    directory: dir,
    fetchImpl: async (url, init) => {
      calls += 1
      assert.equal(String(url), `${MODEL_BASE}/models`)
      assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${LLM}`)
      assert.equal(new Headers(init.headers).get("x-qurwork-version"), "1.7.5")
      return Response.json(live)
    },
    log: quiet,
  })

  const out = await rt.models({}, { auth: { llmToken: LLM } })
  assert.equal(calls, 1)
  assert.deepEqual(Object.keys(out).sort(), ["m-bare", "m-dup", "m-tool"])
  assert.equal(out["m-dup"].name, "first", "first duplicate record wins")
  assert.equal(out["m-dup"].limit.context, 100)
  assert.equal(out["m-dup"].supportsImage, true)
  assert.equal(out["m-bare"].capabilities.input.image, false)
  assert.equal(out["m-bare"].capabilities.toolcall, true)
  assert.equal(out["m-bare"].capabilities.reasoning, true)
  assert.deepEqual(out["m-bare"].modalities, { input: ["text"], output: ["text"] })
  assert.equal(out["m-tool"].capabilities.toolcall, false)
  assert.equal(out["m-tool"].capabilities.reasoning, false)
  assert.equal(out["m-tool"].modalities.input.includes("voice"), true)
  for (const flags of [out["m-bare"].capabilities.input, out["m-bare"].capabilities.output]) {
    assert.deepEqual(Object.keys(flags).sort(), ["audio", "image", "pdf", "text", "video"])
  }

  const cached = await rt.models({}, { auth: { llmToken: LLM } })
  assert.equal(calls, 1, "cache hit makes no upstream call")
  assert.equal(cached["m-dup"].name, "first")
  const file = JSON.parse(readFileSync(join(dir, "quwork-plus-models-cache.json"), "utf8"))
  assert.equal(Array.isArray(file[MODEL_BASE].list), true)
  assert.equal(typeof file[MODEL_BASE].at, "number")

  const staticOut = await rt.models({}, {})
  assert.equal(staticOut[FALLBACK], true)
  assert.equal(Object.keys(staticOut).length, 10)
  const static2 = await makeRuntime({ directory: "", fetchImpl: async () => { throw new Error("nope") }, log: quiet }).models({}, { auth: { llmToken: LLM } })
  assert.equal(static2[FALLBACK], true)
  assert.equal(static2["deepseek-flash"].limit.output, 384000)
})

test("models concurrent single-flight and failure writes no cache", async (t) => {
  const dir = tempDir(t)
  let calls = 0
  let release
  const gate = new Promise((r) => (release = r))
  const rt = makeRuntime({
    directory: dir,
    now: () => 1234,
    fetchImpl: async () => {
      calls += 1
      await gate
      return Response.json({ data: [{ id: "only" }] })
    },
    log: quiet,
  })
  const pending = Promise.all(["a", "b", "c", "d"].map((t2) => rt.models({}, { auth: { llmToken: `llm-${t2}` } })))
  release()
  const results = await pending
  assert.equal(calls, 1)
  for (const r of results) assert.deepEqual(Object.keys(r), ["only"])

  let failCalls = 0
  const failing = makeRuntime({
    directory: dir,
    modelBaseUrl: "https://other.test/v1",
    fetchImpl: async () => {
      failCalls += 1
      return new Response("no", { status: 500 })
    },
    log: quiet,
  })
  const miss = await failing.models({}, { auth: { llmToken: LLM } })
  assert.equal(miss[FALLBACK], true)
  const table = JSON.parse(readFileSync(join(dir, "quwork-plus-models-cache.json"), "utf8"))
  assert.equal(table["https://other.test/v1"], undefined)
  await failing.models({}, { auth: { llmToken: LLM } })
  assert.equal(failCalls, 2, "failure stays retryable")
})

test("refreshModels explicit refresh writes only on success", async (t) => {
  const dir = tempDir(t)
  let calls = 0
  const rt = makeRuntime({
    directory: dir,
    now: () => 2000,
    fetchImpl: async () => {
      calls += 1
      return Response.json({ data: [{ id: "live-1" }, { id: "live-2" }] })
    },
    log: quiet,
  })
  const noToken = await rt.refreshModels({})
  assert.equal(noToken.ok, false)
  assert.equal(calls, 0)
  const r = await rt.refreshModels({ llmToken: LLM })
  assert.equal(r.ok, true)
  assert.equal(r.count, 2)
  assert.equal(calls, 1)
  const cached = await rt.models({}, { auth: { llmToken: LLM } })
  assert.deepEqual(Object.keys(cached).sort(), ["live-1", "live-2"])
  assert.equal(calls, 1)

  const bad = makeRuntime({ directory: dir, modelBaseUrl: "https://bad.test/v1", fetchImpl: async () => new Response("x", { status: 404 }), log: quiet })
  const rb = await bad.refreshModels({ access: "sk" })
  assert.equal(rb.ok, false)
  assert.equal("count" in rb, false)
})

test("usage realtime windows, stop semantics, aside failures and headers", async (t) => {
  assert.equal(entitlementOf({ data: { points_entitlement: { total_points: "10.5" } } }).total, 10.5)
  assert.equal(entitlementOf({ data: { amount: 3 } }).total, 3)
  assert.equal(entitlementOf({ data: { points: "4" } }).total, 4)

  const real = {
    data: {
      amount: 0,
      quota: 0,
      used_quota: 12,
      points_entitlement: {
        total_points: "1099.60",
        permanent_points: "1099.60",
        limited_points: "0.00",
        active_subscription: { name: "标准版" },
      },
    },
  }
  let calls = 0
  let headersSeen
  const rt = makeRuntime({
    directory: "",
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init) => {
      calls += 1
      headersSeen = new Headers(init.headers)
      assert.equal(String(url), `${PLATFORM_BASE}/api/user/self`)
      return Response.json(real)
    },
    log: quiet,
  })
  const u1 = await rt.usage({ llmToken: LLM, token: PLATFORM_TOKEN })
  const u2 = await rt.usage({ llmToken: LLM, refresh: PLATFORM_TOKEN })
  assert.equal(calls, 2, "usage is realtime, never cached")
  assert.equal(u1.error, undefined)
  assert.equal(u2.windows.find((w) => w.name === "额度 · 平台积分").balance, 1099.6)
  assert.equal(u1.windows[0].used, undefined)
  assert.equal(u1.windows[0].limit, undefined)
  assert.equal(u1.windows.find((w) => w.name === "额度 · 永久积分").aside, true)
  assert.equal(u1.windows.find((w) => w.name === "额度 · 受限积分").display, "0.00")
  assert.match(u1.windows.find((w) => w.name.startsWith("说明 · 订阅")).name, /标准版/)
  assert.equal(headersSeen.get("x-qurwork-version"), null, "usage carries no client version headers")

  const zero = makeRuntime({
    directory: "",
    now: () => 1_700_000_000_000,
    fetchImpl: async () => Response.json({ data: { points_entitlement: { total_points: "0.00" } } }),
    log: quiet,
  })
  const uz = await zero.usage({ llmToken: LLM, token: PLATFORM_TOKEN })
  const stop = uz.windows.find((w) => w.name === "停用 · 额度耗尽")
  assert.ok(stop)
  assert.equal(stop.used, 100)
  assert.equal(stop.limit, 100)
  assert.equal(stop.aside, undefined)
  assert.equal(Date.parse(stop.resetsAt), 1_700_000_000_000 + 30 * 60 * 1000)

  const zeroSub = makeRuntime({
    directory: "",
    fetchImpl: async () => Response.json({ data: { points_entitlement: { total_points: 0, active_subscription: "pro" } } }),
    log: quiet,
  })
  const uzs = await zeroSub.usage({ llmToken: LLM, token: PLATFORM_TOKEN })
  assert.equal(uzs.windows.some((w) => w.name.startsWith("停用 · ")), false)
  assert.match(uzs.windows.find((w) => w.name.startsWith("说明 · 订阅")).name, /pro/)

  const noToken = await rt.usage({ llmToken: LLM, accountId: "13800000000" })
  assert.equal(noToken.windows[0].aside, true)
  assert.match(noToken.windows[0].name, /说明 · 额度不可读/)
  assert.match(noToken.windows[0].display, /13800000000/)
  const none = await rt.usage({})
  assert.match(none.windows[0].display, /llmToken/)

  const cases = [
    [async () => new Response("no", { status: 401 }), /HTTP 401/],
    [async () => Response.json({ success: false, message: "bad" }), /业务失败/],
    [async () => Response.json({ data: { something: 1 } }), /没有积分字段/],
    [async () => { throw new Error("ETIMEDOUT") }, /网络/],
  ]
  for (const [fetchImpl, re] of cases) {
    const u = await makeRuntime({ directory: "", fetchImpl, log: quiet }).usage({ llmToken: LLM, token: PLATFORM_TOKEN })
    assert.equal(u.error, undefined)
    assert.equal(u.windows[0].aside, true)
    assert.match(u.windows[0].name, re)
  }
})

test("refresh half-life, throttle, persistence and isolation of llmToken", async (t) => {
  const dir = tempDir(t)
  const iat = 1_795_110_136
  const exp = iat + 7200
  const tokenJwt = jwt(iat, exp)
  const rt0 = makeRuntime({ directory: dir, log: quiet })
  rt0.store.put({ llmToken: tokenJwt, token: PLATFORM_TOKEN, expire: exp })
  const authFile = join(dir, "plugin-auth.json")
  const raw = JSON.parse(readFileSync(authFile, "utf8"))
  raw["quwork-plus"].custom = "keep"
  writeFileSync(authFile, JSON.stringify(raw))

  let calls = 0
  const urls = []
  const beforeHalf = makeRuntime({
    directory: dir,
    now: () => (iat + 3599) * 1000,
    fetchImpl: async () => { calls += 1; return Response.json({ token: "new" }) },
    log: quiet,
  })
  const early = await beforeHalf.refresh({ llmToken: tokenJwt, token: PLATFORM_TOKEN, expire: exp })
  assert.equal(early.refreshed, false)
  assert.equal(early.reason, "not-due")
  assert.equal(calls, 0)

  let clock = (iat + 3601) * 1000
  const rt = makeRuntime({
    directory: dir,
    now: () => clock,
    fetchImpl: async (url, init) => {
      calls += 1
      urls.push(String(url))
      assert.equal(String(url), `${PLATFORM_BASE}/api/user/refresh`)
      const h = new Headers(init.headers)
      assert.equal(h.get("authorization"), `Bearer ${PLATFORM_TOKEN}`)
      assert.equal(h.get("x-qurwork-version"), null)
      return Response.json({ token: "platform-new", expire: exp + 7200 })
    },
    log: quiet,
  })
  const late = await rt.refresh({ llmToken: tokenJwt, token: PLATFORM_TOKEN, expire: exp })
  assert.equal(late.refreshed, true)
  assert.equal(late.persisted, true)
  assert.equal(calls, 1)
  const saved = JSON.parse(readFileSync(authFile, "utf8"))["quwork-plus"]
  assert.equal(saved.token, "platform-new")
  assert.equal(saved.expire, exp + 7200)
  assert.equal(saved.llmToken, tokenJwt)
  assert.equal(saved.access, tokenJwt)
  assert.equal(saved.custom, "keep")

  clock += 5000
  const throttled = await rt.refresh({ llmToken: tokenJwt, token: PLATFORM_TOKEN, expire: exp })
  assert.equal(throttled.reason, "throttled")
  assert.equal(calls, 1)

  const far = makeRuntime({ log: quiet, fetchImpl: async () => { calls += 1; return Response.json({}) } })
  const future = Math.round((Date.now() + 2 * 3600_000) / 1000)
  const notDue = await far.refresh({ llmToken: LLM, token: PLATFORM_TOKEN, expire: future })
  assert.equal(notDue.reason, "not-due")
  const noTok = await far.refresh({ llmToken: LLM })
  assert.equal(noTok.reason, "no-platform-token")

  const failing = makeRuntime({
    directory: dir,
    now: () => clock + 120_000,
    fetchImpl: async () => new Response("no", { status: 500 }),
    log: quiet,
  })
  const before = readFileSync(authFile, "utf8")
  const failed = await failing.refresh({ llmToken: tokenJwt, token: "another-token-should-still-throttle-or-fail", expire: 1 })
  assert.equal(failed.refreshed, false)
  if (failed.reason !== "throttled") assert.equal(readFileSync(authFile, "utf8"), before)
})

test("loader rewriting, shaping, passthrough, Request body/signal and non-chat passthrough", async () => {
  const { calls, fetchImpl } = fakeFetch(async () => new Response("{}", { status: 200 }))
  const rt = makeRuntime({ fetchImpl, log: quiet })
  const loader = await rt.loader(async () => ({ llmToken: LLM, access: LLM, token: PLATFORM_TOKEN }))
  assert.equal(loader.baseURL, MODEL_BASE)
  assert.equal(loader.apiKey, LLM)
  assert.equal(loader.llmToken, LLM)
  assert.ok(loader.headers["X-QurWork-Version"])

  await loader.fetch("https://placeholder.test/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 999 }),
    headers: { "X-QurWork-Env": "dev" },
  })
  assert.equal(calls[0].url, `${MODEL_BASE}/chat/completions`)
  let h = new Headers(calls[0].init.headers)
  assert.equal(h.get("authorization"), `Bearer ${LLM}`)
  assert.equal(h.get("authorization").includes(PLATFORM_TOKEN), false)
  assert.equal(h.get("x-qurwork-env"), "dev")
  assert.equal(h.get("x-qurwork-version"), "1.7.5")
  assert.equal(h.get("traceparent"), null)
  assert.equal(h.get("x-request-id"), null)
  assert.match(h.get("user-agent"), /^pi\/1\.5\.0 \(.+; node\/v/)
  assert.ok(h.get("user-agent").includes(process.versions.node))
  const shaped = JSON.parse(calls[0].init.body)
  assert.equal(shaped.stream, true)
  assert.deepEqual(shaped.stream_options, { include_usage: true })
  assert.deepEqual(shaped.thinking, { type: "enabled" })
  assert.equal(shaped.reasoning_effort, "high")
  assert.equal(shaped.max_tokens, 999)

  const rawBody = '{\n  "model": "glm-5.2",\n  "messages": [{"role":"user","content":"hi"}]\n}'
  const passRt = makeRuntime({ fetchImpl, bodyMode: "passthrough", log: quiet })
  const passLoader = await passRt.loader(async () => ({ llmToken: LLM }))
  await passLoader.fetch("https://placeholder.test/v1/chat/completions", { method: "POST", body: rawBody })
  assert.equal(calls[1].init.body, rawBody)

  const parts = [
    { type: "text", text: "look" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
  ]
  await loader.fetch("https://placeholder.test/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "qwen3.8-flash", messages: [{ role: "user", content: parts }] }),
  })
  assert.deepEqual(JSON.parse(calls[2].init.body).messages[0].content, parts)

  await loader.fetch("https://platform.test/api/user/self", { method: "GET", headers: { Authorization: `Bearer ${PLATFORM_TOKEN}` } })
  assert.equal(calls[3].url, "https://platform.test/api/user/self")
  assert.equal(new Headers(calls[3].init.headers).get("authorization"), `Bearer ${PLATFORM_TOKEN}`)

  const ac = new AbortController()
  const request = new Request("https://placeholder.test/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.2", messages: [] }),
    headers: { "x-custom": "yes" },
    signal: ac.signal,
  })
  await loader.fetch(request)
  assert.equal(calls[4].url, `${MODEL_BASE}/chat/completions`)
  h = new Headers(calls[4].init.headers)
  assert.equal(h.get("x-custom"), "yes")
  assert.equal(calls[4].init.signal instanceof AbortSignal, true)
  assert.equal(calls[4].init.signal.aborted, false)
  assert.equal(calls[4].init.method, "POST")
  assert.equal(JSON.parse(calls[4].init.body).stream, true)

  const empty = await makeRuntime({ fetchImpl, log: quiet }).loader(async () => ({}))
  assert.deepEqual(empty, {})
})

test("loader forwards response status without retry and triggers side-channel refresh", async () => {
  let seen = 0
  let refreshAuth = null
  const rt = makeRuntime({
    fetchImpl: async () => {
      seen += 1
      return new Response('{"error":"boom"}', { status: 429 })
    },
    log: quiet,
  })
  let refreshCalls = 0
  const hook = await import("../core/loader.mjs").then((m) =>
    m.createLoader({
      fetchImpl: async () => {
        seen += 1
        return new Response("{}", { status: 429 })
      },
      log: quiet,
      refresh: (auth) => {
        refreshCalls += 1
        refreshAuth = auth
        return Promise.resolve()
      },
    }),
  )
  const loader = await hook(async () => ({ llmToken: LLM, token: PLATFORM_TOKEN, expire: 1 }))
  const resp = await loader.fetch("https://placeholder.test/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(resp.status, 429)
  assert.equal(seen, 1)
  assert.equal(refreshCalls, 1)
  assert.equal(refreshAuth.llmToken, LLM)
  assert.ok(rt)
})

test("sms login form, headers, session isolation, failures and persistence", async (t) => {
  const dir = tempDir(t)
  const seen = []
  const rt = makeRuntime({
    directory: dir,
    platformBaseUrl: "https://platform.test",
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init })
      if (String(url).endsWith("/api/sendVerifyCode")) return Response.json({ success: true, message: "发送成功" })
      const payload = JSON.parse(String(init.body))
      if (payload.verification_code === "000000") return Response.json({ success: false, message: "验证码错误或已过期" })
      if (payload.phone === "13900000000") return Response.json({ success: true, data: { token: "pt-b", llm_token: "sk-b", expire: 1800000000, user: { id: "u-b" } } })
      return Response.json({ success: true, data: { token: "pt-a", llm_token: "sk-a", expire: 1800000000, user: { id: "u-a", phone: "13800000000" } } })
    },
    log: quiet,
  })
  const methods = rt.methods({ pollIntervalMs: 1 })
  const sms = methods[0]
  assert.equal(sms.type, "oauth")
  assert.equal(typeof sms.callback, "function")
  assert.equal(sms.prompts[0].validate("13800000000"), null)
  assert.equal(typeof sms.prompts[0].validate("123"), "string")

  const bad = await sms.authorize({ phone: "123" })
  assert.equal(bad.type, "failed")
  assert.equal(seen.length, 0)

  const a = await sms.authorize({ phone: "13800000000" })
  const b = await sms.authorize({ phone: "13900000000" })
  assert.equal(a.method, "code")
  const send = seen[0]
  assert.match(send.url, /\/api\/sendVerifyCode$/)
  assert.equal(send.url.includes("aliyun_captcha"), false)
  let h = new Headers(send.init.headers)
  assert.match(h.get("content-type"), /application\/x-www-form-urlencoded/)
  assert.equal(h.get("x-qurwork-env"), null)
  assert.equal(h.get("x-qurwork-version"), null)
  assert.match(String(send.init.body), /phone=13800000000/)
  assert.match(String(send.init.body), /type=login/)

  const badFmt = await a.callback("12")
  assert.equal(badFmt.type, "failed")
  const wrong = await a.callback("000000")
  assert.equal(wrong.type, "failed")
  assert.match(wrong.error, /验证码/)

  const resA = await a.callback("123456")
  const resB = await b.callback("654321")
  assert.equal(resA.type, "success")
  assert.equal(resA.access, "sk-a")
  assert.equal(resA.refresh, "pt-a")
  assert.equal(resA.expires, 1800000000 * 1000)
  assert.equal(resA.accountId, "13800000000")
  assert.equal(resA.metadata.uid, "u-a")
  assert.equal(resB.access, "sk-b", "concurrent sms sessions stay isolated")
  assert.equal(resB.accountId, "13900000000")
  assert.ok("refresh" in resA)
  assert.equal((await a.callback("123456")).type, "failed", "successful session is consumed")
  const login = seen.find((c) => c.url.endsWith("/api/user/client/login"))
  const payload = JSON.parse(String(login.init.body))
  assert.equal(payload.platform, "qurvis")
  assert.match(payload.device_identifier, /^[0-9a-f]{64}$/)
  assert.equal(payload.device_uuid, "")
  h = new Headers(login.init.headers)
  assert.equal(h.get("x-qurwork-version"), null)
  assert.match(h.get("content-type"), /application\/json/)
  const stored = rt.store.list()
  assert.equal(stored.length, 2)
  assert.equal(stored.find((x) => x.llmToken === "sk-a").token, "pt-a")
  assert.equal(stored.find((x) => x.llmToken === "sk-a").accountId, "13800000000")

  const missing = await makeRuntime({
    directory: "",
    fetchImpl: async (url) => String(url).includes("sendVerifyCode") ? Response.json({ success: true }) : Response.json({ success: true, data: { token: "t" } }),
    log: quiet,
  }).methods({}).find((m) => m.label.includes("手机号"))
  assert.equal((await missing.authorize({ phone: "13800000000" })).method, "code")
  const noLlm = await missing.callback("123456")
  assert.equal(noLlm.type, "failed")
  assert.match(noLlm.error, /llm_token/)

  const limited = await makeRuntime({
    directory: "",
    fetchImpl: async () => Response.json({ success: false, message: "验证码发送过于频繁，请稍后再试" }),
    log: quiet,
  }).methods({})[0]
  const lim = await limited.authorize({ phone: "13800000000" })
  assert.equal(lim.type, "failed")
  assert.match(lim.error, /过于频繁/)
})

test("browser login explicit open, polling criteria, timeout, abort and platform guard", async () => {
  const opened = []
  let readCalls = 0
  const queue = []
  let clock = 0
  let sleeps = []
  let pollFlag = false
  const opts = () => ({
    platform: "win32",
    option: (key) => (key === "pollfaster" ? pollFlag : false),
    openExternal: async (url) => opened.push(url),
    pollIntervalMs: 4,
    pollMs: 30,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    now: () => clock,
    readLocal: () => {
      readCalls += 1
      return queue[Math.min(readCalls - 1, queue.length - 1)]
    },
  })
  const rt = makeRuntime({ log: quiet })
  const m = rt.methods(opts())[1]
  const auth = await m.authorize({})
  assert.equal(auth.method, "other")
  assert.equal(auth.url, "https://quwork.cn/")
  assert.equal(opened[0], "https://quwork.cn/")
  assert.equal(readCalls, 0, "authorize must not scan local credential")

  const OLD = "sk-old", NEW = "sk-new", PT = "pt-new"
  queue.push({ ok: false, error: "none" }, { ok: true, llmToken: NEW, token: PT, expire: 1800000000, phone: "13800000000" })
  readCalls = 0
  clock = 0
  const r = await auth.callback(undefined, {})
  assert.equal(r.type, "success")
  assert.equal(r.access, NEW)
  assert.equal(r.refresh, PT)
  assert.equal(r.expires, 1800000000 * 1000)
  assert.equal(r.accountId, "13800000000")

  for (const [baseline, next] of [
    [{ ok: true, llmToken: OLD, sessionUpdatedAt: 1, fileMtime: 1 }, { ok: true, llmToken: OLD, sessionUpdatedAt: 2, fileMtime: 1 }],
    [{ ok: true, llmToken: OLD, sessionUpdatedAt: 1, fileMtime: 1 }, { ok: true, llmToken: OLD, sessionUpdatedAt: 1, fileMtime: 2 }],
    [{ ok: true, llmToken: OLD, sessionUpdatedAt: 1, fileMtime: 1, hasPlatformToken: false }, { ok: true, llmToken: OLD, sessionUpdatedAt: 1, fileMtime: 1, hasPlatformToken: true, token: PT }],
  ]) {
    assert.equal(isNewCredential(next, baseline), true)
  }
  assert.equal(isNewCredential({ ok: false }, {}), false)

  queue.length = 0
  queue.push({ ok: true, llmToken: OLD, sessionUpdatedAt: 1, fileMtime: 1 }, { ok: true, llmToken: OLD, sessionUpdatedAt: 1, fileMtime: 1 }, { ok: true, llmToken: OLD, sessionUpdatedAt: 1, fileMtime: 1 })
  readCalls = 0
  clock = 0
  const m2 = rt.methods({ ...opts(), pollMs: 10 }).find((x) => x.label.includes("浏览器"))
  const timed = await m2.callback(undefined, {})
  assert.equal(timed.type, "failed")
  assert.match(timed.error, /3 分钟/)
  assert.equal(sleeps.every((ms) => ms === 4), true)

  const ac = new AbortController()
  sleeps = []
  clock = 0
  const m3 = rt.methods({
    ...opts(),
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
      ac.abort()
    },
    readLocal: () => ({ ok: false }),
  }).find((x) => x.label.includes("浏览器"))
  const cancelled = await m3.callback(undefined, { signal: ac.signal })
  assert.equal(cancelled.type, "failed")
  assert.match(cancelled.error, /取消/)
  assert.equal(sleeps.length, 1)

  const linux = rt.methods({ platform: "linux" }).find((x) => x.label.includes("浏览器"))
  const lr = await linux.authorize({})
  assert.equal(lr.type, "failed")
  assert.match(lr.error, /只支持 Windows/)
  assert.equal((await linux.callback(undefined, {})).type, "failed")

  sleeps = []
  clock = 0
  pollFlag = true
  const m4 = rt.methods({
    ...opts(),
    pollIntervalMs: undefined,
    pollMs: 2000,
    readLocal: () => ({ ok: false }),
  }).find((x) => x.label.includes("浏览器"))
  await m4.callback(undefined, {})
  assert.equal(sleeps.every((ms) => ms === 1000), true, "pollfaster read dynamically at callback time")
})

test("paste methods, batch import method, client writes and local store persistence", async (t) => {
  const dir = tempDir(t)
  const writes = []
  const toasts = []
  const client = {
    auth: { set: async ({ path, body }) => { writes.push({ key: path.id, body }) } },
    tui: { showToast: (o) => toasts.push(o) },
  }
  const rt = makeRuntime({ directory: dir, log: quiet })
  const methods = rt.methods({ client })
  const pasteLlm = methods[2]
  const pasteBoth = methods[3]
  const importer = methods[4]
  assert.deepEqual(pasteLlm.prompts.map((x) => x.key), ["llmToken"])
  assert.deepEqual(pasteBoth.prompts.map((x) => x.key), ["llmToken", "token"])
  assert.equal(pasteLlm.prompts[0].type, "password")

  const p1 = await pasteLlm.authorize({ llmToken: "sk-p1" })
  assert.equal(p1.type, "success")
  assert.equal(p1.refresh, "")
  assert.equal("expires" in p1, false)
  assert.equal(p1.accountId, "llm_token:sk-p1")
  const p2 = await pasteBoth.authorize({ llmToken: "sk-p1", token: "pt-1" })
  assert.equal(p2.refresh, "pt-1")
  assert.equal(rt.store.list()[0].token, "pt-1")
  await pasteBoth.authorize({ llmToken: "sk-p1", token: "" })
  assert.equal(rt.store.list()[0].token, "pt-1", "empty token keeps old")

  assert.equal((await importer.authorize({ text: "" })).type, "failed")
  const started = await importer.authorize({ text: JSON.stringify({ llmToken: "sk-b1", token: "pt-b1" }) })
  const res = await started.callback()
  assert.equal(res.type, "success")
  assert.equal(res.access, "sk-b1")
  assert.equal(writes.length, 1)
  assert.match(writes[0].key, /^quwork-plus#\d+$/)
  assert.deepEqual(writes[0].body, { type: "oauth", refresh: "pt-b1", access: "sk-b1", expires: 0, accountId: "llm_token:sk-b1", metadata: { token: "pt-b1" } })

  const two = await (await importer.authorize({ text: [JSON.stringify({ llmToken: "sk-b2" }), "bad line", JSON.stringify({ llmToken: "sk-b3" })].join("\n") })).callback()
  assert.equal(two.type, "success")
  assert.equal(two.access, "sk-b2")
  assert.equal(writes.filter((w) => w.body.access === "sk-b3").length, 1)
  assert.match(toasts.at(-1).message, /第 2 条/)
  assert.equal(toasts.at(-1).variant, "warning")

  const dup = await (await importer.authorize({ text: JSON.stringify({ llmToken: "sk-p1" }) })).callback()
  assert.equal(dup.type, "failed")
  assert.match(dup.error, /已存在/)

  const items = Array.from({ length: 101 }, (_, i) => ({ llmToken: `sk-many-${i}` }))
  const countBefore = writes.length
  const many = await (await importer.authorize({ text: JSON.stringify(items) })).callback()
  assert.equal(many.type, "success")
  assert.equal(writes.length - countBefore, 100)
  assert.match(toasts.at(-1).message, /超出单次 100 条上限/)

  const soloToasts = []
  const noSetClient = { tui: { showToast: (o) => soloToasts.push(o) } }
  const noClient = makeRuntime({ directory: tempDir(t), log: quiet }).methods({ client: noSetClient })[4]
  const solo = await (await noClient.authorize({ text: JSON.stringify({ llmToken: "sk-solo" }) })).callback()
  assert.equal(solo.type, "success")
  const multiNoClient = await (await noClient.authorize({ text: [JSON.stringify({ llmToken: "sk-s1" }), JSON.stringify({ llmToken: "sk-s2" })].join("\n") })).callback()
  assert.equal(multiNoClient.type, "success")
  assert.match(soloToasts.at(-1).message, /client\.auth\.set/)
})

test("checkin outcomes, headers and until normalization", async () => {
  const plan = (status, claim, claimResp) => {
    const calls = []
    const fetchImpl = async (url, init = {}) => {
      const p = new URL(String(url)).pathname
      calls.push(`${init.method ?? "GET"} ${p}`)
      if (p.endsWith("/api/user/daily-reward/status")) return Response.json({ success: true, data: status })
      if (p.endsWith("/api/user/daily-reward/claim")) return claimResp ?? Response.json({ success: true, data: claim })
      return Response.json({ success: true, data: {} })
    }
    return { calls, fetchImpl }
  }

  const done = plan({ claimed: true, consecutive_days: 3, next_refresh_at: 1795190400 })
  const rtDone = makeRuntime({ platformBaseUrl: "https://p.test", fetchImpl: done.fetchImpl, log: quiet })
  const rd = await rtDone.checkin({ token: PLATFORM_TOKEN })
  assert.equal(rd.outcome, "done")
  assert.equal("ok" in rd, false)
  assert.equal(rd.streak, 3)
  assert.equal(rd.until, 1795190400 * 1000)
  assert.equal(done.calls.some((c) => c.includes("/claim")), false)

  const claimed = plan({ claimed: false, can_claim: true }, { granted: 50, points: 150, consecutive_days: 2 })
  const rc = await makeRuntime({ platformBaseUrl: "https://p.test", fetchImpl: claimed.fetchImpl, log: quiet }).checkin({ refresh: PLATFORM_TOKEN })
  assert.equal(rc.outcome, "claimed")
  assert.equal(rc.credit, 50)
  assert.equal(rc.streak, 2)
  assert.deepEqual(claimed.calls, ["GET /api/user/daily-reward/status", "POST /api/user/daily-reward/claim"])
  assert.match(rc.message, /\+50/)

  const wechat = plan({ claimed: false, wechat_required: true })
  const rw = await makeRuntime({ platformBaseUrl: "https://p.test", fetchImpl: wechat.fetchImpl, log: quiet }).checkin({ token: PLATFORM_TOKEN })
  assert.equal(rw.outcome, "ineligible")
  assert.match(rw.message, /微信/)
  assert.match(rw.message, /wechat_bind_required/)

  const already = plan({}, null, Response.json({ success: false, message: "今日已领取，请勿重复签到" }))
  const ra = await makeRuntime({ platformBaseUrl: "https://p.test", fetchImpl: already.fetchImpl, log: quiet }).checkin({ token: PLATFORM_TOKEN })
  assert.equal(ra.outcome, "done")

  const claimWechat = plan({}, null, Response.json({ success: false, message: '{"error_code":"wechat_bind_required"} 请先绑定微信' }))
  const rcw = await makeRuntime({ platformBaseUrl: "https://p.test", fetchImpl: claimWechat.fetchImpl, log: quiet }).checkin({ token: PLATFORM_TOKEN })
  assert.equal(rcw.outcome, "ineligible")

  const rejected = plan({}, null, Response.json({ success: false, message: "服务器开小差" }))
  const rr = await makeRuntime({ platformBaseUrl: "https://p.test", fetchImpl: rejected.fetchImpl, log: quiet }).checkin({ token: PLATFORM_TOKEN })
  assert.equal(rr.outcome, "failed")
  assert.equal(rr.message, "服务器开小差")
  assert.equal("ok" in rr, false)

  const rn = await makeRuntime({ platformBaseUrl: "https://p.test", fetchImpl: async () => { throw new Error("socket hang up") }, log: quiet }).checkin({ token: PLATFORM_TOKEN })
  assert.equal(rn.outcome, "failed")
  assert.match(rn.message, /socket hang up/)

  const r0 = await makeRuntime({ fetchImpl: async () => { throw new Error("no") }, log: quiet }).checkin({ access: "sk-only" })
  assert.equal(r0.outcome, "ineligible")
  assert.match(r0.message, /平台 token/)

  let seenH = null
  await makeRuntime({
    platformBaseUrl: "https://p.test",
    fetchImpl: async (url, init) => {
      seenH = new Headers(init.headers)
      return Response.json({ success: true, data: { claimed: true } })
    },
    log: quiet,
  }).checkin({ token: PLATFORM_TOKEN })
  assert.equal(seenH.get("x-qurwork-version"), "1.7.5")
})

test("plugin loader/usage/checkin accept getAuth first argument and import hook works", async (t) => {
  const dir = tempDir(t)
  const calls = []
  const p = await QuWorkPlusPlugin({ directory: dir }, {
    log: quiet,
    fetchImpl: async (url, init) => {
      calls.push(String(url))
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "m1" }] })
      if (String(url).endsWith("/api/user/self")) return Response.json({ data: { points_entitlement: { total_points: "5.00" } } })
      return Response.json({ success: true, data: { claimed: true } })
    },
  })
  const auth = { llmToken: LLM, access: LLM, token: PLATFORM_TOKEN, expire: 1 }
  const usage = await p.auth.usage(async () => auth)
  assert.equal(usage.windows[0].balance, 5)
  const loader = await p.auth.loader(async () => auth)
  assert.equal(typeof loader.fetch, "function")
  const check = await p.auth.checkin(async () => auth)
  assert.equal(check.outcome, "done")
  const models = await p.provider.models({}, { auth })
  assert.deepEqual(Object.keys(models), ["m1"])

  const results = await p.auth.import([JSON.stringify({ llmToken: "sk-import-1" })])
  assert.equal(Array.isArray(results), true)
  assert.equal(results[0].type, "success")
  assert.equal(results[0].access, "sk-import-1")
  assert.equal(p.auth.importFroms.en.length > 0, true)
})

test("browser profile priority, sqlite/yaml/leveldb parsing and device id", (t) => {
  const root = tempDir(t)
  const profileA = join(root, "Profile-A")
  const profileB = join(root, "Profile-B")
  const ldbA = join(profileA, "Local Storage", "leveldb")
  const ldbB = join(profileB, "Local Storage", "leveldb")
  mkdirSync(ldbA, { recursive: true })
  mkdirSync(ldbB, { recursive: true })
  writeFileSync(join(ldbA, "000003.log"), 'BLOB{"llmToken":"sk-other","accessToken":"pt-x"}')
  writeFileSync(join(ldbB, "000004.log"), '_https://quwork.cn\u0000{"accessToken":"pt-b","llmToken":"sk-quwork","expiresAt":1800000000000,"updatedAt":"2026-01-01T00:00:00Z"}')
  const got = readFromBrowserProfiles({
    dirs: [profileA, profileB],
    stat: (p) => ({ mtimeMs: String(p).includes("Profile-A") ? 9000 : 1000 }),
  })
  assert.equal(got.ok, true)
  assert.equal(got.llmToken, "sk-quwork", "host hint wins over newer mtime")
  assert.equal(got.token, "pt-b")
  assert.equal(got.expire, 1800000000)
  assert.equal(got.hasPlatformToken, true)
  assert.equal(got.source.startsWith("browser:"), true)
  assert.equal(got.sessionUpdatedAt, Date.parse("2026-01-01T00:00:00Z"))

  const sameHint = readFromBrowserProfiles({ dirs: [profileA, profileB], stat: () => ({ mtimeMs: 5 }) })
  assert.equal(sameHint.ok, true)
  const locked = readFromBrowserProfiles({ dirs: [profileA], readFile: () => { throw new Error("EBUSY") } })
  assert.equal(locked.ok, false)

  const parsed = parseSessionFromSqlite(Buffer.from('SQLite\u0000{"accessToken":"pt-1","llmToken":"sk-1","expiresAt":1800000000000,"createdAt":1}'))
  assert.equal(parsed.llmToken, "sk-1")
  assert.equal(parsed.accessToken, "pt-1")
  assert.equal(parsed.expiresAt, 1800000000000)
  assert.deepEqual(parseSessionFromSqlite("no session"), { llmToken: "", accessToken: "", expiresAt: 0, updatedAt: 0 })
  assert.equal(parseSessionFromSqlite('{"llmToken":"sk-esc","note":"a } \\" brace"}').llmToken, "sk-esc")
  assert.equal(parseSessionFromSqlite('{"llm_token":"sk-under","access_token":"pt-under"}').llmToken, "sk-under")

  const yaml = 'QURIVS_LLM_API_KEY: "sk-yaml"\nDEEPSEEK_API_KEY: "sk-deep"\n'
  assert.equal(yamlValue(yaml, "QURIVS_LLM_API_KEY"), "sk-yaml")
  const paths = { sqlite: "X:/missing.sqlite", credentialsYaml: "X:/creds.yaml", leveldb: "X:/ldb" }
  const readFile = (p) => {
    if (p === paths.credentialsYaml) return yaml
    throw new Error("ENOENT")
  }
  const cred = readLocalCredential({ paths, readFile })
  assert.equal(cred.ok, true)
  assert.equal(cred.llmToken, "sk-yaml")
  assert.equal(cred.source, "credentials-yaml")

  const ldbFile = join("X:/ldb", "000001.log")
  const fakeFiles = {
    "X:/db.sqlite": `{"llmToken":"sk-sql","accessToken":"pt-sql","expiresAt":1800000000000,"updatedAt":1800000000000}`,
    "X:/creds.yaml": yaml,
    [ldbFile]: `{"llmToken":"sk-ldb","accessToken":"pt-ldb"}`,
  }
  const paths2 = { sqlite: "X:/db.sqlite", credentialsYaml: "X:/creds.yaml", leveldb: "X:/ldb" }
  const sql = readLocalCredential({ paths: paths2, readFile: (p) => { if (!(p in fakeFiles)) throw new Error("ENOENT"); return fakeFiles[p] } })
  assert.equal(sql.source, "sqlite")
  assert.equal(sql.expire, 1800000000)
  const ldb = readLocalCredential({
    paths: paths2,
    readFile: (p) => { if (p in fakeFiles && !p.endsWith(".sqlite") && !p.endsWith(".yaml")) return fakeFiles[p]; throw new Error("ENOENT") },
    readDir: (d) => (d === paths2.leveldb ? ["000001.log"] : []),
  })
  assert.equal(ldb.source, "leveldb")
  assert.equal(ldb.llmToken, "sk-ldb")
  const none = readLocalCredential({ paths: paths2, readFile: () => { throw new Error("ENOENT") } })
  assert.equal(none.ok, false)
  assert.match(none.error, /没在本机找到/)

  const explicitBrowser = readLocalCredential({
    paths: paths2,
    dirs: [profileB],
    readFile: (p) => { if (p === join(ldbB, "000004.log")) return '{"llmToken":"sk-browser","accessToken":"pt-br"}'; throw new Error("ENOENT") },
    readDir: () => ["000004.log"],
  })
  assert.equal(explicitBrowser.source.startsWith("browser:"), true)
  assert.equal(explicitBrowser.llmToken, "sk-browser")

  const dirs = browserProfileDirs({
    platform: "win32",
    env: { LOCALAPPDATA: root, APPDATA: join(root, "roaming") },
    exists: (p) => {
      try {
        return statSync(p).isDirectory()
      } catch {
        return false
      }
    },
  })
  assert.ok(Array.isArray(dirs))

  const a = deviceIdentifierFrom({ machineGuid: "GUID-A", smbiosUuid: "UUID-B" })
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.equal(a, deviceIdentifierFrom({ machineGuid: "GUID-A", smbiosUuid: "UUID-B" }))
  assert.equal(
    deviceIdentifierFrom({ machineGuid: "GUID-A", smbiosUuid: "00000000-0000-0000-0000-000000000000" }),
    deviceIdentifierFrom({ machineGuid: "GUID-A" }),
  )
  assert.equal(readJwtClaims(jwt(10, 20)).iat, 10)
  assert.equal(pastHalfLife(100, 200, 149), false)
  assert.equal(pastHalfLife(100, 200, 150), true)
  assert.equal(shapeBody({ model: "glm-5.2", stream: false }).stream, true)
})
