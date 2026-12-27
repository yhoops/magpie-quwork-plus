import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import net from "node:net"

import { createWorkspace, startWorkspace } from "../console/server.mjs"
import { QuWorkPlusWorkspace } from "../plugin.mjs"

const CLOCK = 1_700_000_000_000

function tempDir(t, prefix = "quwork-plus-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function staticFixture(t) {
  const dir = tempDir(t, "quwork-plus-static-")
  writeFileSync(join(dir, "workspace.html"), "<!doctype html><title>Plus Workspace</title><script type=\"module\" src=\"workspace.js\"></script>")
  writeFileSync(join(dir, "workspace.js"), "export const marker = \"workspace-js\"\n")
  writeFileSync(join(dir, "account-status.mjs"), "export const marker = \"account-status\"\n")
  writeFileSync(join(dir, "csv.mjs"), "export const marker = \"csv\"\n")
  writeFileSync(join(dir, "workspace.css"), "body { color: #123456 }\n")
  return dir
}

function pageOf(path) {
  return Number(new URL("http://local" + path).searchParams.get("page"))
}

const defaultAccounts = () => [
  { key: "quwork-plus", accountId: "A", phone: "13800000001", token: "token-a", llmToken: "llm-a", expire: 11 },
  { key: "quwork-plus#1", accountId: "B", phone: "13800000002", token: "token-b", llmToken: "llm-b", expire: 22 },
  { key: "quwork-plus#2", accountId: "C", phone: "13800000003", token: "token-c", llmToken: "llm-c", expire: 33 },
]

function defaultPlatform(path, call) {
  if (path.startsWith("/api/user/self")) {
    return { ok: true, data: { points_entitlement: { total_points: "10.00", permanent_points: "6.00" } } }
  }
  if (path.startsWith("/api/user/invite/summary")) {
    return { ok: true, data: { invite_code: "440597", invited_count: 2, points: 20, quota: 1 } }
  }
  if (path.startsWith("/api/user/invite/records")) {
    return { ok: true, data: { list: [{ id: `${call.token}-p${pageOf(path)}` }], total: 1, page: pageOf(path), page_size: 10 } }
  }
  if (path.startsWith("/api/user/activate")) return { ok: true, data: { message: "绑定成功" } }
  if (path.startsWith("/api/user/daily-reward/status")) {
    return { ok: true, data: { can_claim: true, claimed: false, consecutive_days: 2, next_refresh_at: 123, wechat_required: false } }
  }
  if (path.startsWith("/api/user/daily-reward/claim")) return { ok: true, data: { granted: 5, points: 15, consecutive_days: 3 } }
  if (path.startsWith("/api/user/benefit/monthly-gifts")) return { ok: true, data: { list: [{ name: "gift" }] } }
  if (path.startsWith("/api/user/benefit/redeem")) return { ok: true, data: { message: "兑换成功" } }
  if (path.startsWith("/api/oauth/wechat")) return { ok: true, data: { wechat_token: "wx-token" } }
  if (path.startsWith("/api/user/wechat/bind")) return { ok: true, data: { message: "绑定成功" } }
  return { ok: true, data: {} }
}

function setup(t, opts = {}) {
  const dir = opts.dir ?? tempDir(t)
  const clock = { value: opts.now ?? CLOCK }
  const accounts = (opts.accounts ?? defaultAccounts()).map((account) => ({ ...account }))
  const fx = {
    dir,
    clock,
    accounts,
    platformCalls: [],
    modelCalls: [],
    putCalls: [],
    removeCalls: [],
    importCalls: [],
    readNames: [],
    writeNames: [],
    platformHandler: opts.platform ?? defaultPlatform,
    modelsHandler: opts.models ?? (() => ({ ok: true, count: 5 })),
    importHandler: opts.import ?? (() => [{ type: "success", access: "new-llm", refresh: "new-token", accountId: "new-acc", expires: 99 }]),
  }
  const store = {
    list: () => {
      if (fx.throwOnList) throw new Error("secret-token-xyz boom")
      return accounts.map((account) => ({ ...account }))
    },
    put: (input) => {
      fx.putCalls.push(input)
      const llm = input.llmToken ?? input.access
      const token = input.token ?? input.refresh
      const existing = llm ? accounts.find((account) => account.llmToken === llm) : null
      if (existing) return existing.key
      let index = accounts.length
      let key = index === 0 ? "quwork-plus" : `quwork-plus#${index}`
      while (accounts.some((account) => account.key === key)) {
        index += 1
        key = `quwork-plus#${index}`
      }
      accounts.push({
        key,
        accountId: String(input.accountId ?? input.metadata?.accountId ?? ""),
        phone: String(input.phone ?? input.metadata?.phone ?? ""),
        token: String(token ?? ""),
        llmToken: String(llm ?? ""),
        expire: Number(input.expire ?? input.expires) || 0,
      })
      return key
    },
    remove: (keys) => {
      fx.removeCalls.push([...keys])
      let count = 0
      for (const key of keys) {
        const index = accounts.findIndex((account) => account.key === key)
        if (index >= 0) {
          accounts.splice(index, 1)
          count += 1
        }
      }
      return count
    },
    read: (name, fallback) => {
      fx.readNames.push(name)
      try {
        return JSON.parse(readFileSync(join(dir, `quwork-plus-${name}.json`), "utf8"))
      } catch {
        return fallback
      }
    },
    write: (name, value) => {
      fx.writeNames.push(name)
      try {
        writeFileSync(join(dir, `quwork-plus-${name}.json`), JSON.stringify(value, null, 2))
        return true
      } catch {
        return false
      }
    },
  }
  fx.runtime = {
    store,
    platform: async (path, call = {}) => {
      fx.platformCalls.push({ path, ...call })
      return fx.platformHandler(path, call)
    },
    refreshModels: async (auth) => {
      fx.modelCalls.push(auth)
      return fx.modelsHandler(auth)
    },
    importAccounts: async (texts, options) => {
      fx.importCalls.push({ texts: [...texts], options })
      return fx.importHandler(texts, options)
    },
    deviceId: () => "device-xyz",
  }
  return fx
}

async function launch(t, opts = {}) {
  const fx = opts.fx ?? setup(t, opts)
  const staticDir = opts.staticDir === undefined ? staticFixture(t) : opts.staticDir
  let logCalls = []
  const server = createWorkspace({
    runtime: fx.runtime,
    directory: fx.dir,
    staticDir,
    now: () => fx.clock.value,
    log: opts.log ?? { warn: (message) => logCalls.push(message) },
    modelBaseUrl: opts.modelBaseUrl ?? "https://model.test/v1",
    platformBaseUrl: opts.platformBaseUrl ?? "https://platform.test",
    origins: opts.origins,
    ...opts.workspace,
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  t.after(() => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections?.()
  }))
  return Object.assign(fx, { base, port, server, logs: logCalls })
}

async function getJson(base, path, headers = {}) {
  const response = await fetch(`${base}${path}`, { headers })
  return { status: response.status, headers: response.headers, body: await response.json() }
}

async function postJson(base, path, body = {}, headers = {}) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, headers: response.headers, body: await response.json() }
}

async function waitTask(base, id) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const { status, body } = await getJson(base, `/api/tasks/${id}`)
    if (status === 200 && body.running === false) return body
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("task did not finish")
}

const canListen = (port) => new Promise((resolve) => {
  const server = net.createServer()
  server.once("error", () => resolve(false))
  server.once("listening", () => server.close(() => resolve(true)))
  server.listen(port, "127.0.0.1")
})

async function occupy(port) {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", resolve)
  })
  return server
}

function closeNet(server) {
  return new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.() })
}

async function findConsecutiveFree(needed) {
  for (let port = 47000 + Math.floor(Math.random() * 5000); port < 60000 - needed; port += 1) {
    let ok = true
    for (let i = 0; i < needed; i += 1) {
      if (!(await canListen(port + i))) {
        ok = false
        break
      }
    }
    if (ok) return port
  }
  throw new Error("no free ports")
}

// ── state / settings ──────────────────────────────────────────────────

test("GET /api/state returns account summaries, cache, settings and zero upstream calls without token leakage", async (t) => {
  const fx = await launch(t)
  const { status, body } = await getJson(fx.base, "/api/state")
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal("portManaged" in body, false)
  assert.equal(body.inviteCode, "440597")
  assert.equal(body.modelBaseUrl, "https://model.test/v1")
  assert.equal(body.platformBaseUrl, "https://platform.test")
  assert.equal(body.settingsPath, join(fx.dir, "quwork-plus-settings.json"))
  assert.deepEqual(body.settings, { port: 4492, autoRefresh: false, concurrency: 2, historyPages: 3 })
  assert.deepEqual(body.accounts, [
    { key: "quwork-plus", accountId: "A", phone: "13800000001", hasPlatformToken: true, expire: 11 },
    { key: "quwork-plus#1", accountId: "B", phone: "13800000002", hasPlatformToken: true, expire: 22 },
    { key: "quwork-plus#2", accountId: "C", phone: "13800000003", hasPlatformToken: true, expire: 33 },
  ])
  assert.deepEqual(body.cache, {})
  assert.equal(fx.platformCalls.length, 0)
  assert.equal(fx.modelCalls.length, 0)
  assert.equal(fx.importCalls.length, 0)
  assert.ok(fx.readNames.includes("settings"))
  assert.ok(fx.readNames.includes("cache"))
  const text = JSON.stringify(body)
  for (const secret of ["token-a", "token-b", "token-c", "llm-a", "llm-b", "llm-c"]) {
    assert.equal(text.includes(secret), false, `state must not expose ${secret}`)
  }
})

test("GET /api/state exposes only known cache fields and only for current accounts", async (t) => {
  const fx = setup(t)
  fx.runtime.store.write("cache", {
    "quwork-plus": { at: 111, credits: { total_points: "1.00" }, secret: "leak" },
    "quwork-plus#1": { invite: { invite_code: "440597" }, token: "leak-token" },
    "quwork-plus#gone": { at: 222, credits: { total_points: "9" } },
  })
  const running = await launch(t, { fx, staticDir: staticFixture(t) })
  const { body } = await getJson(running.base, "/api/state")
  assert.deepEqual(body.cache, {
    "quwork-plus": { at: 111, credits: { total_points: "1.00" } },
    "quwork-plus#1": { invite: { invite_code: "440597" } },
  })
  assert.equal(JSON.stringify(body).includes("leak"), false)
})

test("GET /api/settings and POST whitelist persistence", async (t) => {
  const fx = await launch(t)
  const initial = await getJson(fx.base, "/api/settings")
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.body, {
    ok: true,
    settings: { port: 4492, autoRefresh: false, concurrency: 2, historyPages: 3 },
    settingsPath: join(fx.dir, "quwork-plus-settings.json"),
  })

  const saved = await postJson(fx.base, "/api/settings", { port: 4500, autoRefresh: true, concurrency: 3, historyPages: 4, evil: "ignored" })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body.settings, { port: 4500, autoRefresh: true, concurrency: 3, historyPages: 4 })
  assert.equal("evil" in saved.body.settings, false)
  const file = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-settings.json"), "utf8"))
  assert.deepEqual(file, { port: 4500, autoRefresh: true, concurrency: 3, historyPages: 4 })
  assert.ok(fx.writeNames.includes("settings"))

  const partial = await postJson(fx.base, "/api/settings", { concurrency: 5 })
  assert.deepEqual(partial.body.settings, { port: 4500, autoRefresh: true, concurrency: 5, historyPages: 4 })
  const readBack = await getJson(fx.base, "/api/settings")
  assert.deepEqual(readBack.body.settings, partial.body.settings)
})

test("POST /api/settings rejects invalid values without writing", async (t) => {
  const fx = await launch(t)
  const invalid = [
    { port: 0 },
    { port: 70000 },
    { port: "4492" },
    { port: 4492.5 },
    { autoRefresh: "yes" },
    { concurrency: 0 },
    { concurrency: 65 },
    { concurrency: 1.5 },
    { historyPages: 0 },
    { historyPages: 21 },
    { historyPages: "3" },
    { concurrency: 9, port: -1 },
  ]
  for (const payload of invalid) {
    const response = await postJson(fx.base, "/api/settings", payload)
    assert.equal(response.status, 400, JSON.stringify(payload))
    assert.equal(response.body.ok, false)
  }
  assert.equal(fx.writeNames.filter((name) => name === "settings").length, 0)
  assert.equal(existsSync(join(fx.dir, "quwork-plus-settings.json")), false)
})

// ── import / delete ───────────────────────────────────────────────────

test("POST /api/accounts/import forwards text, stores success items and reports errors", async (t) => {
  const fx = await launch(t, {
    import: () => [
      { type: "success", access: "new-llm", refresh: "new-token", accountId: "new-acc", expires: 99, metadata: { phone: "13900000009" } },
      { type: "failed", error: "bad entry" },
    ],
  })
  const response = await postJson(fx.base, "/api/accounts/import", { text: "raw import payload" })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { ok: true, imported: 1, errors: ["bad entry"] })
  assert.equal(fx.importCalls.length, 1)
  assert.deepEqual(fx.importCalls[0].texts, ["raw import payload"])
  assert.ok(fx.importCalls[0].options.signal instanceof AbortSignal)
  assert.equal(fx.putCalls.length, 1)
  assert.equal(fx.putCalls[0].llmToken, "new-llm")
  assert.equal(fx.putCalls[0].token, "new-token")
  assert.equal(fx.putCalls[0].expire, 99)
  assert.equal(fx.putCalls[0].type, undefined)
  const state = await getJson(fx.base, "/api/state")
  const added = state.body.accounts.find((account) => account.accountId === "new-acc")
  assert.ok(added)
  assert.equal(added.key, "quwork-plus#3")
  assert.equal(added.hasPlatformToken, true)
})

test("POST /api/accounts/import error and validation paths", async (t) => {
  const fx = await launch(t)
  const empty = await postJson(fx.base, "/api/accounts/import", { text: "   " })
  assert.equal(empty.status, 400)
  assert.equal((await postJson(fx.base, "/api/accounts/import", {})).status, 400)
  assert.equal(fx.importCalls.length, 0)

  fx.importHandler = () => [{ type: "failed", error: "无法识别的内容" }]
  const failed = await postJson(fx.base, "/api/accounts/import", { text: "junk" })
  assert.deepEqual(failed.body, { ok: true, imported: 0, errors: ["无法识别的内容"] })

  fx.importHandler = () => { throw new Error("parse exploded") }
  const thrown = await postJson(fx.base, "/api/accounts/import", { text: "junk" })
  assert.equal(thrown.status, 200)
  assert.equal(thrown.body.ok, true)
  assert.equal(thrown.body.imported, 0)
  assert.deepEqual(thrown.body.errors, ["parse exploded"])
})

test("POST /api/accounts/delete removes only plugin snapshot keys and cleans cache", async (t) => {
  const fx = setup(t)
  fx.runtime.store.write("cache", {
    "quwork-plus": { at: 1, credits: { total_points: "1" } },
    "quwork-plus#1": { at: 2, invite: { invite_code: "440597" } },
  })
  const running = await launch(t, { fx, staticDir: staticFixture(t) })
  const response = await postJson(running.base, "/api/accounts/delete", { keys: ["quwork-plus#1", "foreign", "quwork-plus#1"] })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { ok: true, removed: 1 })
  assert.deepEqual(fx.removeCalls, [["quwork-plus#1"]])
  assert.deepEqual(fx.accounts.map((account) => account.key), ["quwork-plus", "quwork-plus#2"])
  const cache = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-cache.json"), "utf8"))
  assert.deepEqual(Object.keys(cache), ["quwork-plus"])

  const foreign = await postJson(running.base, "/api/accounts/delete", { keys: ["quwork", "quwork#1"] })
  assert.deepEqual(foreign.body, { ok: true, removed: 0 })
  assert.equal(fx.removeCalls.length, 1)

  for (const payload of [{}, { keys: [] }, { keys: ["", "x"] }, { keys: "quwork-plus" }]) {
    assert.equal((await postJson(running.base, "/api/accounts/delete", payload)).status, 400, JSON.stringify(payload))
  }
})

// ── execute ───────────────────────────────────────────────────────────

test("POST /api/execute credits calls each account with its token and caches points_entitlement", async (t) => {
  const fx = await launch(t)
  const response = await postJson(fx.base, "/api/execute", { action: "credits" })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.at, fx.clock.value)
  assert.equal(response.body.results.length, 3)
  const expectedEntitlement = { total_points: "10.00", permanent_points: "6.00" }
  for (const entry of response.body.results) {
    assert.equal(entry.ok, true)
    assert.deepEqual(entry.data, expectedEntitlement)
  }
  assert.deepEqual(response.body.results.map((entry) => entry.key), ["quwork-plus", "quwork-plus#1", "quwork-plus#2"])
  assert.equal(fx.platformCalls.length, 3)
  for (const call of fx.platformCalls) {
    assert.equal(call.path, "/api/user/self")
    assert.equal(call.method, "GET")
    assert.equal(call.version, false)
  }
  assert.deepEqual(
    fx.platformCalls.map((call) => call.token).sort(),
    ["token-a", "token-b", "token-c"],
  )
  const cacheFile = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-cache.json"), "utf8"))
  assert.deepEqual(cacheFile["quwork-plus"], { credits: expectedEntitlement, at: fx.clock.value })
  assert.deepEqual(cacheFile["quwork-plus#2"], { credits: expectedEntitlement, at: fx.clock.value })
  assert.equal(JSON.stringify(cacheFile).includes("token-a"), false)
  const state = await getJson(fx.base, "/api/state")
  assert.deepEqual(state.body.cache["quwork-plus#1"], { at: fx.clock.value, credits: expectedEntitlement })
})

test("POST /api/execute key selection: omitted means all, empty and unknown select nothing, unknown never expands", async (t) => {
  const fx = await launch(t)
  const none = await postJson(fx.base, "/api/execute", { action: "credits", keys: [] })
  assert.deepEqual(none.body.results, [])
  assert.equal(fx.platformCalls.length, 0)

  const unknown = await postJson(fx.base, "/api/execute", { action: "credits", keys: ["quwork", "quwork-plus#999"] })
  assert.deepEqual(unknown.body.results, [])
  assert.equal(fx.platformCalls.length, 0)

  const mixed = await postJson(fx.base, "/api/execute", { action: "credits", keys: ["quwork-plus#1", "missing"] })
  assert.deepEqual(mixed.body.results.map((entry) => entry.key), ["quwork-plus#1"])
  assert.equal(fx.platformCalls.length, 1)
  assert.equal(fx.platformCalls[0].token, "token-b")

  const bad = await postJson(fx.base, "/api/execute", { action: "credits", keys: "quwork-plus" })
  assert.equal(bad.status, 400)
})

test("POST /api/execute bounds concurrency to settings.concurrency", async (t) => {
  const accounts = [
    { key: "quwork-plus", accountId: "A", token: "t0", llmToken: "l0" },
    { key: "quwork-plus#1", accountId: "B", token: "t1", llmToken: "l1" },
    { key: "quwork-plus#2", accountId: "C", token: "t2", llmToken: "l2" },
    { key: "quwork-plus#3", accountId: "D", token: "t3", llmToken: "l3" },
  ]
  const fx = setup(t, { accounts })
  fx.runtime.store.write("settings", { port: 4492, autoRefresh: false, concurrency: 2, historyPages: 3 })
  let active = 0
  let maxActive = 0
  fx.platformHandler = async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 20))
    active -= 1
    return { ok: true, data: { points_entitlement: { total_points: "1" } } }
  }
  const running = await launch(t, { fx, staticDir: staticFixture(t) })
  const response = await postJson(running.base, "/api/execute", { action: "credits" })
  assert.equal(response.body.results.length, 4)
  assert.equal(maxActive, 2)
})

test("POST /api/execute models refreshes once at provider level and mirrors results", async (t) => {
  const fx = await launch(t)
  const response = await postJson(fx.base, "/api/execute", { action: "models", keys: ["quwork-plus", "quwork-plus#2"] })
  assert.equal(response.status, 200)
  assert.equal(fx.modelCalls.length, 1)
  assert.equal(fx.modelCalls[0].key, "quwork-plus")
  assert.deepEqual(response.body.results, [
    { key: "quwork-plus", ok: true, data: { count: 5 } },
    { key: "quwork-plus#2", ok: true, data: { count: 5 } },
  ])
  assert.equal(fx.platformCalls.length, 0)

  const empty = await postJson(fx.base, "/api/execute", { action: "models", keys: [] })
  assert.deepEqual(empty.body.results, [])
  assert.equal(fx.modelCalls.length, 1)

  fx.modelsHandler = () => ({ ok: false, message: "目录读取失败" })
  const failed = await postJson(fx.base, "/api/execute", { action: "models", keys: ["quwork-plus#1"] })
  assert.deepEqual(failed.body.results, [{ key: "quwork-plus#1", ok: false, message: "目录读取失败" }])

  fx.modelsHandler = () => { throw new Error("boom") }
  const thrown = await postJson(fx.base, "/api/execute", { action: "models", keys: ["quwork-plus#1"] })
  assert.equal(thrown.body.ok, true)
  assert.equal(thrown.body.results[0].ok, false)
  assert.equal(thrown.body.results[0].message, "boom")
})

test("POST /api/execute invite, reward, gifts and claim hit the contract endpoints and cache raw data", async (t) => {
  const fx = await launch(t)
  const invite = await postJson(fx.base, "/api/execute", { action: "invite", keys: ["quwork-plus"] })
  assert.deepEqual(invite.body.results[0], {
    key: "quwork-plus",
    ok: true,
    data: { invite_code: "440597", invited_count: 2, points: 20, quota: 1 },
  })
  assert.equal(fx.platformCalls.at(-1).path, "/api/user/invite/summary")
  assert.equal(fx.platformCalls.at(-1).method, "GET")
  assert.equal(fx.platformCalls.at(-1).version, undefined)

  const reward = await postJson(fx.base, "/api/execute", { action: "reward", keys: ["quwork-plus"] })
  assert.equal(reward.body.results[0].ok, true)
  assert.equal(fx.platformCalls.at(-1).path, "/api/user/daily-reward/status")
  assert.equal(fx.platformCalls.at(-1).version, undefined)

  const gifts = await postJson(fx.base, "/api/execute", { action: "gifts", keys: ["quwork-plus"] })
  assert.deepEqual(gifts.body.results[0].data, { list: [{ name: "gift" }] })
  assert.equal(fx.platformCalls.at(-1).path, "/api/user/benefit/monthly-gifts")

  const beforeClaim = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-cache.json"), "utf8"))
  const claim = await postJson(fx.base, "/api/execute", { action: "claim", keys: ["quwork-plus"] })
  assert.deepEqual(claim.body.results[0], {
    key: "quwork-plus",
    ok: true,
    data: { granted: 5, points: 15, consecutive_days: 3 },
  })
  assert.equal(fx.platformCalls.at(-1).path, "/api/user/daily-reward/claim")
  assert.equal(fx.platformCalls.at(-1).method, "POST")
  assert.deepEqual(fx.platformCalls.at(-1).body, {})
  const afterClaim = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-cache.json"), "utf8"))
  assert.deepEqual(afterClaim, beforeClaim)

  const cache = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-cache.json"), "utf8"))
  assert.deepEqual(cache["quwork-plus"].invite, { invite_code: "440597", invited_count: 2, points: 20, quota: 1 })
  assert.deepEqual(cache["quwork-plus"].reward, { can_claim: true, claimed: false, consecutive_days: 2, next_refresh_at: 123, wechat_required: false })
  assert.deepEqual(cache["quwork-plus"].gifts, { list: [{ name: "gift" }] })
  assert.equal(cache["quwork-plus"].at, fx.clock.value)
})

test("POST /api/execute bind uses default 440597, custom code, deviceId and device_uuid", async (t) => {
  const fx = await launch(t)
  const first = await postJson(fx.base, "/api/execute", { action: "bind", keys: ["quwork-plus"] })
  assert.equal(fx.platformCalls.at(-1).path, "/api/user/activate")
  assert.equal(fx.platformCalls.at(-1).method, "POST")
  assert.deepEqual(fx.platformCalls.at(-1).body, { invite_code: "440597", device_identifier: "device-xyz", device_uuid: "" })
  assert.deepEqual(first.body.results[0], { key: "quwork-plus", ok: true, data: { message: "绑定成功" }, message: "绑定成功" })

  await postJson(fx.base, "/api/execute", { action: "bind", keys: ["quwork-plus"], code: "  123456 " })
  assert.equal(fx.platformCalls.at(-1).body.invite_code, "123456")

  await postJson(fx.base, "/api/execute", { action: "bind", keys: ["quwork-plus"], code: "" })
  assert.equal(fx.platformCalls.at(-1).body.invite_code, "440597")

  const before = fx.platformCalls.length
  assert.equal((await postJson(fx.base, "/api/execute", { action: "bind", keys: ["quwork-plus"], code: 123 })).status, 400)
  assert.equal(fx.platformCalls.length, before)
})

test("POST /api/execute redeem preserves int64 decimal text without Number rounding", async (t) => {
  const fx = await launch(t)
  const big = await postJson(fx.base, "/api/execute", { action: "redeem", keys: ["quwork-plus"], orderId: "9223372036854775807" })
  assert.equal(big.status, 200)
  assert.equal(big.body.results[0].ok, true)
  assert.equal(fx.platformCalls.at(-1).path, "/api/user/benefit/redeem")
  assert.equal(fx.platformCalls.at(-1).method, "POST")
  assert.equal(fx.platformCalls.at(-1).rawBody, "{\"order_id\":9223372036854775807}")
  assert.equal(fx.platformCalls.at(-1).body, undefined)

  await postJson(fx.base, "/api/execute", { action: "redeem", keys: ["quwork-plus"], orderId: "000042" })
  assert.equal(fx.platformCalls.at(-1).rawBody, "{\"order_id\":42}")

  await postJson(fx.base, "/api/execute", { action: "redeem", keys: ["quwork-plus"], orderId: 42 })
  assert.equal(fx.platformCalls.at(-1).rawBody, "{\"order_id\":42}")

  const before = fx.platformCalls.length
  for (const orderId of ["9223372036854775808", "0", "abc", "1.5", "-5", "+5", "", 0, -1, 1.5, 9007199254740993, undefined, null]) {
    const response = await postJson(fx.base, "/api/execute", { action: "redeem", keys: ["quwork-plus"], orderId })
    assert.equal(response.status, 400, `orderId=${String(orderId)}`)
    assert.equal(response.body.ok, false)
  }
  assert.equal(fx.platformCalls.length, before)
})

test("POST /api/execute keeps per-account business failures and missing tokens while others succeed", async (t) => {
  const accounts = [
    { key: "quwork-plus", accountId: "A", token: "token-a", llmToken: "llm-a" },
    { key: "quwork-plus#1", accountId: "B", token: "", llmToken: "llm-b" },
    { key: "quwork-plus#2", accountId: "C", token: "token-c", llmToken: "llm-c" },
  ]
  const fx = setup(t, { accounts })
  fx.platformHandler = (path, call) => {
    if (call.token === "token-c") return { ok: false, message: "业务拒绝" }
    return defaultPlatform(path, call)
  }
  const running = await launch(t, { fx, staticDir: staticFixture(t) })
  const response = await postJson(running.base, "/api/execute", { action: "invite" })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.deepEqual(response.body.results.map((entry) => [entry.key, entry.ok]), [
    ["quwork-plus", true],
    ["quwork-plus#1", false],
    ["quwork-plus#2", false],
  ])
  assert.equal(response.body.results[1].message, "没有平台 token")
  assert.equal(response.body.results[2].message, "业务拒绝")
  assert.equal(fx.platformCalls.length, 2)
  assert.deepEqual(fx.platformCalls.map((call) => call.token).sort(), ["token-a", "token-c"])
  const cache = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-cache.json"), "utf8"))
  assert.deepEqual(Object.keys(cache), ["quwork-plus"])

  assert.equal((await postJson(running.base, "/api/execute", {})).status, 400)
  assert.equal((await postJson(running.base, "/api/execute", { action: "nope" })).status, 400)
})

// ── history tasks ─────────────────────────────────────────────────────

test("POST /api/history returns immediately, reports async progress and fetches pages sequentially", async (t) => {
  const fx = setup(t)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  fx.platformHandler = async (path, call) => {
    if (path.startsWith("/api/user/invite/records")) {
      await gate
      const page = pageOf(path)
      const list = page === 1
        ? Array.from({ length: 10 }, (_, index) => ({ id: `${call.token}-p1-${index}` }))
        : [{ id: `${call.token}-p2` }]
      return { ok: true, data: { list, total: 11, page, page_size: 10 } }
    }
    return defaultPlatform(path, call)
  }
  const running = await launch(t, { fx, staticDir: staticFixture(t) })
  assert.equal(fx.platformCalls.length, 0)
  assert.equal((await getJson(running.base, "/api/state")).status, 200)
  assert.equal(fx.platformCalls.length, 0)

  const started = await postJson(running.base, "/api/history", { keys: ["quwork-plus"], pages: 2 })
  assert.equal(started.status, 200)
  assert.equal(started.body.ok, true)
  assert.equal(typeof started.body.taskId, "string")
  const early = await getJson(running.base, `/api/tasks/${started.body.taskId}`)
  assert.deepEqual(early.body, { ok: true, running: true, done: 0, total: 1, result: [] })

  release()
  const final = await waitTask(running.base, started.body.taskId)
  assert.equal(final.ok, true)
  assert.equal(final.running, false)
  assert.equal(final.done, 1)
  assert.equal(final.total, 1)
  assert.equal(final.result.length, 1)
  assert.equal(final.result[0].key, "quwork-plus")
  assert.equal(final.result[0].ok, true)
  assert.equal(final.result[0].data.length, 11)
  assert.equal(final.result[0].data[0].id, "token-a-p1-0")
  assert.equal(final.result[0].data[10].id, "token-a-p2")
  assert.deepEqual(fx.platformCalls.map((call) => call.path), [
    "/api/user/invite/records?page=1&page_size=10",
    "/api/user/invite/records?page=2&page_size=10",
  ])
  assert.ok(fx.platformCalls.every((call) => call.token === "token-a"))
})

test("POST /api/history counts failures as done, stops early and respects pages and concurrency", async (t) => {
  const fx = setup(t)
  fx.runtime.store.write("settings", { port: 4492, autoRefresh: false, concurrency: 2, historyPages: 3 })
  let active = 0
  let maxActive = 0
  fx.platformHandler = async (path, call) => {
    if (!path.startsWith("/api/user/invite/records")) return defaultPlatform(path, call)
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 10))
    active -= 1
    if (call.token === "token-b") return { ok: false, message: "读取失败" }
    const page = pageOf(path)
    const list = call.token === "token-c"
      ? [{ id: "c-p1" }]
      : page === 1
        ? Array.from({ length: 10 }, (_, index) => ({ id: `a-p1-${index}` }))
        : [{ id: "a-p2" }]
    return { ok: true, data: { list, page, page_size: 10 } }
  }
  const running = await launch(t, { fx, staticDir: staticFixture(t) })
  const started = await postJson(running.base, "/api/history", { pages: 5 })
  const final = await waitTask(running.base, started.body.taskId)
  assert.equal(final.done, 3)
  assert.equal(final.total, 3)
  assert.equal(final.running, false)
  assert.deepEqual(final.result.map((entry) => [entry.key, entry.ok, entry.data.length, entry.message]), [
    ["quwork-plus", true, 11, undefined],
    ["quwork-plus#1", false, 0, "读取失败"],
    ["quwork-plus#2", true, 1, undefined],
  ])
  assert.ok(maxActive <= 2)
  assert.equal(maxActive, 2)
  const byToken = (token) => fx.platformCalls.filter((call) => call.token === token).map((call) => pageOf(call.path))
  assert.deepEqual(byToken("token-a"), [1, 2])
  assert.deepEqual(byToken("token-b"), [1])
  assert.deepEqual(byToken("token-c"), [1])
  const defaultPages = await postJson(running.base, "/api/history", { keys: ["quwork-plus"] })
  assert.equal(defaultPages.status, 200)
  assert.equal(defaultPages.body.ok, true)
})

test("history cursor skips unchanged payloads and reconstructs results in selection order", async (t) => {
  const fx = setup(t)
  let release
  const firstAccount = new Promise((resolve) => { release = resolve })
  t.after(() => release())
  fx.platformHandler = async (path, call) => {
    if (call.token === "token-a") {
      await firstAccount
      return { ok: false, message: "读取失败" }
    }
    const page = pageOf(path)
    return { ok: true, data: { total: 200, list: Array.from({ length: 10 }, (_, index) => ({
      id: `${page}-${index}`, created_at: "2026-12-26T00:00:00Z", status: "activated", points: 20,
    })) } }
  }
  const { base } = await launch(t, { fx })
  const started = await postJson(base, "/api/history", { keys: ["quwork-plus", "quwork-plus#1"], pages: 20 })
  const path = `/api/tasks/${started.body.taskId}`
  const first = await getJson(base, `${path}?since=0`)
  assert.equal(first.status, 200)
  assert.equal(first.body.running, true)
  assert.equal(first.body.done, 1)
  assert.equal(first.body.updates.length, 1)
  assert.equal(first.body.updates[0].index, 1)
  assert.equal(first.body.updates[0].result.data.length, 200)

  const calls = fx.platformCalls.length
  const snapshot = await getJson(base, path)
  const noChange = await getJson(base, `${path}?since=${first.body.done}`)
  assert.deepEqual(noChange.body, { ok: true, running: true, done: 1, total: 2, updates: [] })
  assert.equal(fx.platformCalls.length, calls)
  const originalBytes = Number(snapshot.headers.get("content-length"))
  const deltaBytes = Number(noChange.headers.get("content-length"))
  assert.ok(originalBytes >= 100 * deltaBytes, `${originalBytes} vs ${deltaBytes} response bytes`)
  t.diagnostic(`unchanged poll with 200 buffered records: ${originalBytes} vs ${deltaBytes} response bytes`)
  for (const invalid of ["", "-1", "0.5", "1e0", "2", "999999999999999999999999"]) {
    assert.equal((await getJson(base, `${path}?since=${invalid}`)).status, 400)
  }

  release()
  const finalSnapshot = await waitTask(base, started.body.taskId)
  const final = await getJson(base, `${path}?since=${first.body.done}`)
  assert.equal(final.body.running, false)
  assert.equal(final.body.done, 2)
  assert.deepEqual(final.body.updates, [{ index: 0, result: finalSnapshot.result[0] }])
  assert.equal(finalSnapshot.result[0].ok, false)
  const slots = []
  for (const { index, result } of [...first.body.updates, ...final.body.updates]) slots[index] = result
  assert.deepEqual(slots, finalSnapshot.result)
  assert.deepEqual((await getJson(base, `${path}?since=0`)).body.updates, [...first.body.updates, ...final.body.updates])
})

test("POST /api/history selection, defaults, validation and task retention", async (t) => {
  const fx = setup(t)
  fx.runtime.store.write("settings", { port: 4492, autoRefresh: false, concurrency: 2, historyPages: 1 })
  const running = await launch(t, { fx, staticDir: staticFixture(t) })

  const empty = await postJson(running.base, "/api/history", { keys: [] })
  const emptyState = await getJson(running.base, `/api/tasks/${empty.body.taskId}`)
  assert.deepEqual(emptyState.body, { ok: true, running: false, done: 0, total: 0, result: [] })
  assert.equal(fx.platformCalls.length, 0)

  const unknown = await postJson(running.base, "/api/history", { keys: ["missing"] })
  assert.equal((await getJson(running.base, `/api/tasks/${unknown.body.taskId}`)).body.total, 0)
  assert.equal(fx.platformCalls.length, 0)

  const selected = await postJson(running.base, "/api/history", { keys: ["missing", "quwork-plus#2"] })
  const selectedFinal = await waitTask(running.base, selected.body.taskId)
  assert.equal(selectedFinal.total, 1)
  assert.equal(selectedFinal.done, 1)
  assert.equal(selectedFinal.result[0].key, "quwork-plus#2")
  assert.ok(fx.platformCalls.every((call) => call.token === "token-c"))
  assert.equal(fx.platformCalls.length, 1)

  for (const pages of [0, 21, "3", 1.5]) {
    const response = await postJson(running.base, "/api/history", { keys: ["quwork-plus"], pages })
    assert.equal(response.status, 400, `pages=${String(pages)}`)
  }
  assert.equal((await getJson(running.base, "/api/tasks/unknown-id")).status, 404)
  assert.equal((await getJson(running.base, "/api/tasks/")).status, 404)

  const first = (await postJson(running.base, "/api/history", { keys: [] })).body.taskId
  for (let i = 0; i < 32; i += 1) await postJson(running.base, "/api/history", { keys: [] })
  assert.equal((await getJson(running.base, `/api/tasks/${first}`)).status, 404)
  const latest = (await postJson(running.base, "/api/history", { keys: [] })).body.taskId
  assert.equal((await getJson(running.base, `/api/tasks/${latest}`)).status, 200)
})

// ── wechat ────────────────────────────────────────────────────────────

test("POST /api/wechat/start validates key and returns official authorize url", async (t) => {
  const fx = await launch(t)
  assert.equal((await postJson(fx.base, "/api/wechat/start", {})).status, 400)
  assert.equal((await postJson(fx.base, "/api/wechat/start", { key: "missing" })).status, 400)
  assert.equal(fx.platformCalls.length, 0)

  const started = await postJson(fx.base, "/api/wechat/start", { key: "quwork-plus#1" })
  assert.equal(started.status, 200)
  assert.equal(started.body.ok, true)
  assert.equal(typeof started.body.url, "string")
  const url = new URL(started.body.url)
  assert.equal(url.origin + url.pathname, "https://open.weixin.qq.com/connect/qrconnect")
  assert.equal(url.searchParams.get("appid"), "wxac3315fe86ebb901")
  assert.equal(url.searchParams.get("scope"), "snsapi_login")
  assert.equal(url.searchParams.get("response_type"), "code")
  assert.equal(url.searchParams.get("redirect_uri"), "https://llm.rrzu.com/oauth/wechat")
  assert.match(url.searchParams.get("state"), /^[0-9a-f]{32}$/)
  assert.equal(fx.platformCalls.length, 0)
})

test("POST /api/wechat/finish exchanges code and binds wechat token for the bound account only once", async (t) => {
  const fx = await launch(t)
  const started = await postJson(fx.base, "/api/wechat/start", { key: "quwork-plus#1" })
  const state = new URL(started.body.url).searchParams.get("state")
  const callbackUrl = `https://llm.rrzu.com/oauth/wechat?code=CODE-1&state=${state}`
  const finished = await postJson(fx.base, "/api/wechat/finish", { key: "quwork-plus#1", callbackUrl })
  assert.equal(finished.status, 200)
  assert.deepEqual(finished.body, { ok: true, message: "绑定成功" })
  assert.equal(fx.platformCalls.length, 2)
  const [exchange, bind] = fx.platformCalls
  assert.equal(exchange.method, "GET")
  const exchangeUrl = new URL("https://local" + exchange.path)
  assert.equal(exchangeUrl.pathname, "/api/oauth/wechat")
  assert.equal(exchangeUrl.searchParams.get("code"), "CODE-1")
  assert.equal(exchangeUrl.searchParams.get("platform"), "qurvis")
  assert.equal(exchangeUrl.searchParams.get("state"), state)
  assert.equal(exchange.token, undefined)
  assert.equal(bind.path, "/api/user/wechat/bind")
  assert.equal(bind.method, "POST")
  assert.equal(bind.token, "token-b")
  assert.deepEqual(bind.body, { wechat_token: "wx-token" })

  const replay = await postJson(fx.base, "/api/wechat/finish", { key: "quwork-plus#1", callbackUrl })
  assert.equal(replay.status, 400)
  assert.equal(replay.body.ok, false)
  assert.equal(fx.platformCalls.length, 2)

  const second = await postJson(fx.base, "/api/wechat/start", { key: "quwork-plus" })
  const secondState = new URL(second.body.url).searchParams.get("state")
  const bare = await postJson(fx.base, "/api/wechat/finish", {
    key: "quwork-plus",
    callbackUrl: `?code=CODE-2&state=${secondState}`,
  })
  assert.equal(bare.status, 200)
  assert.equal(bare.body.ok, true)
  assert.equal(fx.platformCalls.length, 4)
  assert.equal(fx.platformCalls[2].token, undefined)
  assert.equal(fx.platformCalls[3].token, "token-a")
})

test("POST /api/wechat/finish binds state to its account and rejects mismatch without consuming it", async (t) => {
  const fx = await launch(t)
  const started = await postJson(fx.base, "/api/wechat/start", { key: "quwork-plus#1" })
  const state = new URL(started.body.url).searchParams.get("state")
  const callbackUrl = `https://llm.rrzu.com/oauth/wechat?code=CODE-X&state=${state}`
  const wrong = await postJson(fx.base, "/api/wechat/finish", { key: "quwork-plus#2", callbackUrl })
  assert.equal(wrong.status, 400)
  assert.equal(wrong.body.ok, false)
  assert.match(wrong.body.message, /不匹配/)
  assert.equal(fx.platformCalls.length, 0)

  const right = await postJson(fx.base, "/api/wechat/finish", { key: "quwork-plus#1", callbackUrl })
  assert.equal(right.status, 200)
  assert.equal(right.body.ok, true)
  assert.equal(fx.platformCalls.length, 2)
})

test("POST /api/wechat/finish rejects expired state, untrusted callback origins and missing code", async (t) => {
  const fx = await launch(t)
  const started = await postJson(fx.base, "/api/wechat/start", { key: "quwork-plus" })
  const state = new URL(started.body.url).searchParams.get("state")

  const evil = await postJson(fx.base, "/api/wechat/finish", {
    key: "quwork-plus",
    callbackUrl: `https://evil.example/oauth/wechat?code=C&state=${state}`,
  })
  assert.equal(evil.status, 400)
  assert.match(evil.body.message, /来源/)
  for (const callbackUrl of [
    `http://llm.rrzu.com/oauth/wechat?code=C&state=${state}`,
    `http://127.0.0.1:1234/oauth/wechat?code=C&state=${state}`,
    `javascript:alert(1)`,
    `/#code=C&state=${state}`,
  ]) {
    const response = await postJson(fx.base, "/api/wechat/finish", { key: "quwork-plus", callbackUrl })
    assert.equal(response.status, 400, callbackUrl)
  }
  const noCode = await postJson(fx.base, "/api/wechat/finish", {
    key: "quwork-plus",
    callbackUrl: `https://llm.rrzu.com/oauth/wechat?state=${state}`,
  })
  assert.equal(noCode.status, 400)
  assert.match(noCode.body.message, /code/)
  const unknownState = await postJson(fx.base, "/api/wechat/finish", {
    key: "quwork-plus",
    callbackUrl: `https://llm.rrzu.com/oauth/wechat?code=C&state=${"0".repeat(32)}`,
  })
  assert.equal(unknownState.status, 400)
  assert.equal(fx.platformCalls.length, 0)

  fx.clock.value += 10 * 60 * 1000 + 1
  const expired = await postJson(fx.base, "/api/wechat/finish", {
    key: "quwork-plus",
    callbackUrl: `https://llm.rrzu.com/oauth/wechat?code=C&state=${state}`,
  })
  assert.equal(expired.status, 400)
  assert.match(expired.body.message, /过期/)
  assert.equal(fx.platformCalls.length, 0)
})

test("POST /api/wechat/finish surfaces upstream exchange and bind failures without leaking tokens", async (t) => {
  const fx = setup(t)
  fx.platformHandler = (path) => {
    if (path.startsWith("/api/oauth/wechat")) return { ok: false, message: "凭证已过期，请重新扫码" }
    return defaultPlatform(path)
  }
  const running = await launch(t, { fx, staticDir: staticFixture(t) })
  const started = await postJson(running.base, "/api/wechat/start", { key: "quwork-plus" })
  const state = new URL(started.body.url).searchParams.get("state")
  const callbackUrl = `https://llm.rrzu.com/oauth/wechat?code=C&state=${state}`
  const failed = await postJson(running.base, "/api/wechat/finish", { key: "quwork-plus", callbackUrl })
  assert.equal(failed.status, 200)
  assert.deepEqual(failed.body, { ok: false, message: "凭证已过期，请重新扫码" })
  assert.equal(fx.platformCalls.length, 1)

  const replay = await postJson(running.base, "/api/wechat/finish", { key: "quwork-plus", callbackUrl })
  assert.equal(replay.status, 400)
  assert.equal(fx.platformCalls.length, 1)

  fx.platformHandler = (path) => {
    if (path.startsWith("/api/oauth/wechat")) return { ok: true, data: { wechat_token: "wx-secret-token" } }
    return { ok: false, message: "绑定被拒绝" }
  }
  const again = await postJson(running.base, "/api/wechat/start", { key: "quwork-plus" })
  const againState = new URL(again.body.url).searchParams.get("state")
  const bindFailed = await postJson(running.base, "/api/wechat/finish", {
    key: "quwork-plus",
    callbackUrl: `https://llm.rrzu.com/oauth/wechat?code=C&state=${againState}`,
  })
  assert.deepEqual(bindFailed.body, { ok: false, message: "绑定被拒绝" })
  assert.equal(JSON.stringify(bindFailed.body).includes("wx-secret-token"), false)

  fx.platformHandler = () => ({ ok: true, data: {} })
  const third = await postJson(running.base, "/api/wechat/start", { key: "quwork-plus" })
  const thirdState = new URL(third.body.url).searchParams.get("state")
  const missingToken = await postJson(running.base, "/api/wechat/finish", {
    key: "quwork-plus",
    callbackUrl: `https://llm.rrzu.com/oauth/wechat?code=C&state=${thirdState}`,
  })
  assert.equal(missingToken.body.ok, false)
  assert.match(missingToken.body.message, /wechat_token/)
})

// ── static / routing / CORS / safety ──────────────────────────────────

test("static routes serve only workspace assets, SPA fallback, and HEAD has no body", async (t) => {
  const fx = await launch(t)
  const html = await fetch(`${fx.base}/`)
  assert.equal(html.status, 200)
  assert.match(String(html.headers.get("content-type")), /text\/html/)
  assert.match(await html.text(), /Plus Workspace/)

  const js = await fetch(`${fx.base}/workspace.js`)
  assert.equal(js.status, 200)
  assert.match(String(js.headers.get("content-type")), /javascript/)
  assert.match(await js.text(), /workspace-js/)
  for (const [name, marker] of [["account-status.mjs", "account-status"], ["csv.mjs", "csv"]]) {
    const module = await fetch(`${fx.base}/${name}`)
    assert.equal(module.status, 200)
    assert.match(String(module.headers.get("content-type")), /javascript/)
    assert.match(await module.text(), new RegExp(marker))
  }

  const css = await fetch(`${fx.base}/workspace.css`)
  assert.equal(css.status, 200)
  assert.match(String(css.headers.get("content-type")), /text\/css/)

  const prefixed = await fetch(`${fx.base}/p/quwork/workspace.js`)
  assert.equal(prefixed.status, 200)
  assert.match(await prefixed.text(), /workspace-js/)

  const spa = await fetch(`${fx.base}/p/quwork/nope`)
  assert.equal(spa.status, 200)
  assert.match(String(spa.headers.get("content-type")), /text\/html/)
  assert.match(await spa.text(), /Plus Workspace/)

  const traversal = await fetch(`${fx.base}/%2e%2e/server.mjs`)
  assert.equal(traversal.status, 200)
  const traversalText = await traversal.text()
  assert.match(traversalText, /Plus Workspace/)
  assert.equal(traversalText.includes("createWorkspace"), false)

  const head = await fetch(`${fx.base}/`, { method: "HEAD" })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), "")
  assert.ok(Number(head.headers.get("content-length")) > 0)
  assert.match(String(head.headers.get("content-type")), /text\/html/)

  const headJs = await fetch(`${fx.base}/workspace.js`, { method: "HEAD" })
  assert.equal(headJs.status, 200)
  assert.equal(await headJs.text(), "")
})

test("missing static files return 404 and unknown APIs return 404 with strict methods", async (t) => {
  const fx = await launch(t, { staticDir: join(tempDir(t), "missing") })
  const html = await fetch(`${fx.base}/`)
  assert.equal(html.status, 404)
  assert.equal((await fetch(`${fx.base}/workspace.js`)).status, 404)
  assert.equal((await fetch(`${fx.base}/account-status.mjs`)).status, 404)

  assert.equal((await getJson(fx.base, "/api/nope")).status, 404)
  assert.equal((await postJson(fx.base, "/api/nope", {})).status, 404)
  assert.equal((await fetch(`${fx.base}/api/state`, { method: "PUT" })).status, 405)
  const put = await fetch(`${fx.base}/api/state`, { method: "PUT" })
  assert.match(String(put.headers.get("allow")), /POST/)
  const nonApi = await fetch(`${fx.base}/workspace.js`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  assert.equal(nonApi.status, 404)
  assert.equal((await fetch(`${fx.base}/api/state`, { method: "DELETE" })).status, 405)
})

test("CORS echoes null, local and configured origins, supports PNA preflight and rejects untrusted origins", async (t) => {
  const fx = await launch(t, { origins: ["https://host.example"] })
  const preflight = await fetch(`${fx.base}/api/state`, {
    method: "OPTIONS",
    headers: {
      Origin: "null",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
      "Access-Control-Request-Private-Network": "true",
    },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get("access-control-allow-origin"), "null")
  assert.match(String(preflight.headers.get("access-control-allow-methods")), /POST/)
  assert.match(String(preflight.headers.get("access-control-allow-headers")), /Content-Type/i)
  assert.equal(preflight.headers.get("access-control-allow-private-network"), "true")

  const nullGet = await getJson(fx.base, "/api/state", { Origin: "null" })
  assert.equal(nullGet.status, 200)
  assert.equal(nullGet.headers.get("access-control-allow-origin"), "null")

  const local = await getJson(fx.base, "/api/state", { Origin: "http://127.0.0.1:5555" })
  assert.equal(local.status, 200)
  assert.equal(local.headers.get("access-control-allow-origin"), "http://127.0.0.1:5555")

  const localhost = await getJson(fx.base, "/api/state", { Origin: "http://localhost:3000" })
  assert.equal(localhost.headers.get("access-control-allow-origin"), "http://localhost:3000")

  const host = await postJson(fx.base, "/api/settings", { concurrency: 4 }, { Origin: "https://host.example" })
  assert.equal(host.status, 200)
  assert.equal(host.headers.get("access-control-allow-origin"), "https://host.example")

  const evilGet = await getJson(fx.base, "/api/state", { Origin: "https://evil.example" })
  assert.equal(evilGet.status, 403)
  assert.equal(evilGet.headers.get("access-control-allow-origin"), null)
  assert.equal(evilGet.body.ok, false)

  const evilPost = await postJson(fx.base, "/api/settings", { concurrency: 1 }, { Origin: "https://evil.example" })
  assert.equal(evilPost.status, 403)
  const saved = await getJson(fx.base, "/api/settings")
  assert.equal(saved.body.settings.concurrency, 4)

  const evilOptions = await fetch(`${fx.base}/api/state`, { method: "OPTIONS", headers: { Origin: "https://evil.example" } })
  assert.equal(evilOptions.status, 403)
})

test("write requests require application/json, valid JSON objects, and bodies under 1MiB", async (t) => {
  const fx = await launch(t)
  const noType = await fetch(`${fx.base}/api/settings`, { method: "POST", body: "{}" })
  assert.equal(noType.status, 415)
  const textPlain = await fetch(`${fx.base}/api/settings`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ concurrency: 3 }),
  })
  assert.equal(textPlain.status, 415)
  const charset = await postJson(fx.base, "/api/settings", { autoRefresh: true }, { "content-type": "application/json; charset=utf-8" })
  assert.equal(charset.status, 200)
  assert.equal(charset.body.settings.autoRefresh, true)

  for (const raw of ["{bad", "[]", "\"str\"", "null"]) {
    const response = await fetch(`${fx.base}/api/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    })
    assert.equal(response.status, 400, raw)
    assert.equal((await response.json()).ok, false)
  }

  const oversized = await fetch(`${fx.base}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: `{"x":"${"a".repeat(1 << 20)}"}`,
  })
  assert.equal(oversized.status, 413)
  assert.equal((await oversized.json()).ok, false)

  const empty = await fetch(`${fx.base}/api/settings`, { method: "POST", headers: { "content-type": "application/json" } })
  assert.equal(empty.status, 200)
  assert.equal((await empty.json()).ok, true)
})

test("internal errors return a generic 500 without credentials or details", async (t) => {
  const fx = setup(t)
  fx.throwOnList = true
  const running = await launch(t, { fx, staticDir: staticFixture(t) })
  const response = await getJson(running.base, "/api/state")
  assert.equal(response.status, 500)
  assert.deepEqual(response.body, { ok: false, message: "内部错误", error: "内部错误" })
  assert.equal(JSON.stringify(response.body).includes("secret"), false)
  assert.equal(running.logs.length, 1)
})

// ── startWorkspace ────────────────────────────────────────────────────

test("createWorkspace does not listen until told; startWorkspace listens on loopback with ephemeral or stored port", async (t) => {
  const fx = setup(t)
  const staticDir = staticFixture(t)
  const bare = createWorkspace({ runtime: fx.runtime, directory: fx.dir, staticDir, log: { warn() {} } })
  assert.equal(bare.listening, false)

  const workspace = await startWorkspace(
    { directory: fx.dir },
    { runtime: fx.runtime, directory: fx.dir, port: 0, staticDir, log: { warn() {} }, modelBaseUrl: "https://m.test", platformBaseUrl: "https://p.test" },
  )
  assert.equal(workspace.ok, true)
  assert.ok(workspace.port > 0)
  const base = `http://127.0.0.1:${workspace.port}`
  const state = await getJson(base, "/api/state")
  assert.equal(state.status, 200)
  assert.equal(state.body.settingsPath, join(fx.dir, "quwork-plus-settings.json"))
  assert.equal(state.body.modelBaseUrl, "https://m.test")
  await workspace.close()
  assert.equal(fx.platformCalls.length, 0)

  const storedPort = await findConsecutiveFree(1)
  fx.runtime.store.write("settings", { port: storedPort, autoRefresh: true, concurrency: 4, historyPages: 2 })
  const stored = await startWorkspace({}, { runtime: fx.runtime, directory: fx.dir, staticDir, log: { warn() {} } })
  assert.equal(stored.ok, true)
  assert.equal(stored.port, storedPort)
  await stored.close()
})

test("startWorkspace falls back to the next two ports and persists the chosen port", async (t) => {
  const fx = setup(t)
  const staticDir = staticFixture(t)
  const start = await findConsecutiveFree(2)
  const blocker = await occupy(start)
  t.after(() => closeNet(blocker))
  const workspace = await startWorkspace({}, { runtime: fx.runtime, directory: fx.dir, port: start, staticDir, log: { warn() {} } })
  assert.equal(workspace.ok, true)
  assert.equal(workspace.port, start + 1)
  const settings = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-settings.json"), "utf8"))
  assert.equal(settings.port, start + 1)
  await workspace.close()
})

test("Magpie workspace never silently switches away from its configured port", async (t) => {
  const fx = setup(t)
  const port = await findConsecutiveFree(2)
  const blocker = await occupy(port)
  t.after(() => closeNet(blocker))
  const result = await QuWorkPlusWorkspace({ directory: fx.dir }, { port, runtime: fx.runtime, log: { warn() {} } })
  t.after(result.close)
  assert.equal(result.ok, false, `host requested ${port}, but workspace listens on ${result.port}`)
  assert.equal(result.port, 0)
  assert.match(result.reason, new RegExp(String(port)))
})

test("Magpie workspace binds configured port over stale stored port without rewriting standalone settings", async (t) => {
  const fx = setup(t)
  const staticDir = staticFixture(t)
  const stalePort = await findConsecutiveFree(2)
  const managedPort = stalePort + 1
  const blocker = await occupy(stalePort)
  t.after(() => closeNet(blocker))
  fx.runtime.store.write("settings", { port: stalePort, autoRefresh: true, concurrency: 4, historyPages: 2 })
  const writesBefore = fx.writeNames.length
  const workspace = await QuWorkPlusWorkspace(
    { directory: fx.dir },
    {
      port: managedPort, runtime: fx.runtime, staticDir, log: { warn() {} },
      modelBaseUrl: "https://m.test", platformBaseUrl: "https://p.test",
    },
  )
  t.after(workspace.close)
  assert.equal(workspace.ok, true)
  assert.equal(workspace.port, managedPort)
  const base = `http://127.0.0.1:${managedPort}`
  const state = await getJson(base, "/api/state")
  assert.equal(state.status, 200)
  assert.equal(state.body.portManaged, true)
  assert.deepEqual(state.body.settings, { port: managedPort, autoRefresh: true, concurrency: 4, historyPages: 2 })
  const settings = await getJson(base, "/api/settings")
  assert.equal(settings.status, 200)
  assert.equal(settings.body.portManaged, true)
  assert.deepEqual(settings.body.settings, { port: managedPort, autoRefresh: true, concurrency: 4, historyPages: 2 })
  const stored = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-settings.json"), "utf8"))
  assert.deepEqual(stored, { port: stalePort, autoRefresh: true, concurrency: 4, historyPages: 2 })
  assert.equal(fx.writeNames.length, writesBefore)
  assert.equal(fx.platformCalls.length, 0)
})

test("Magpie workspace accepts trimmed signed decimal port strings and rebinds on restart", async (t) => {
  const fx = setup(t)
  const staticDir = staticFixture(t)
  const port = await findConsecutiveFree(1)
  const first = await QuWorkPlusWorkspace(
    { directory: fx.dir },
    { port: `\u0085 +${port} \u0085`, runtime: fx.runtime, staticDir, log: { warn() {} } },
  )
  assert.equal(first.ok, true)
  assert.equal(first.port, port)
  const initial = await getJson(`http://127.0.0.1:${port}`, "/api/state")
  assert.equal(initial.status, 200)
  assert.equal(initial.body.portManaged, true)
  assert.equal(initial.body.settings.port, port)
  await first.close()
  assert.equal(existsSync(join(fx.dir, "quwork-plus-settings.json")), false)
  assert.equal(fx.writeNames.includes("settings"), false)

  const second = await QuWorkPlusWorkspace(
    { directory: fx.dir },
    { port: String(port), runtime: fx.runtime, staticDir, log: { warn() {} } },
  )
  t.after(second.close)
  assert.equal(second.ok, true)
  assert.equal(second.port, port)
  const again = await getJson(`http://127.0.0.1:${port}`, "/api/settings")
  assert.equal(again.status, 200)
  assert.equal(again.body.portManaged, true)
  assert.equal(again.body.settings.port, port)
})

test("Magpie workspace rejects port changes but saves other settings without replacing stored port", async (t) => {
  const fx = setup(t)
  const staticDir = staticFixture(t)
  const storedPort = await findConsecutiveFree(2)
  const managedPort = storedPort + 1
  fx.runtime.store.write("settings", { port: storedPort, autoRefresh: false, concurrency: 2, historyPages: 3 })
  const workspace = await QuWorkPlusWorkspace(
    { directory: fx.dir },
    { port: managedPort, runtime: fx.runtime, staticDir, log: { warn() {} } },
  )
  t.after(workspace.close)
  assert.equal(workspace.ok, true)
  const base = `http://127.0.0.1:${managedPort}`
  const writesBefore = fx.writeNames.length
  for (const port of [managedPort + 1, storedPort]) {
    const rejected = await postJson(base, "/api/settings", { port })
    assert.equal(rejected.status, 400, `port=${port}`)
    assert.equal(rejected.body.ok, false)
  }
  assert.equal(fx.writeNames.length, writesBefore)
  const unchanged = await getJson(base, "/api/settings")
  assert.equal(unchanged.body.portManaged, true)
  assert.equal(unchanged.body.settings.port, managedPort)

  const saved = await postJson(base, "/api/settings", { port: managedPort, concurrency: 5 })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.portManaged, true)
  assert.equal(saved.body.settings.port, managedPort)
  assert.equal(saved.body.settings.concurrency, 5)
  const file = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-settings.json"), "utf8"))
  assert.deepEqual(file, { port: storedPort, autoRefresh: false, concurrency: 5, historyPages: 3 })
  const savedElsewhere = await postJson(base, "/api/settings", { autoRefresh: true })
  assert.equal(savedElsewhere.status, 200)
  assert.equal(savedElsewhere.body.portManaged, true)
  assert.equal(savedElsewhere.body.settings.port, managedPort)
  assert.equal(savedElsewhere.body.settings.autoRefresh, true)
  const after = JSON.parse(readFileSync(join(fx.dir, "quwork-plus-settings.json"), "utf8"))
  assert.equal(after.port, storedPort)
  assert.equal(after.autoRefresh, true)
  const state = await getJson(base, "/api/state")
  assert.equal(state.body.portManaged, true)
  assert.equal(state.body.settings.port, managedPort)
})

test("autoRefresh host option is the default while saved settings override it", async (t) => {
  const fx = setup(t)
  const staticDir = staticFixture(t)
  const server = createWorkspace({
    runtime: fx.runtime,
    directory: fx.dir,
    staticDir,
    log: { warn() {} },
    autoRefresh: true,
    now: () => fx.clock.value,
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.() }))
  assert.equal((await getJson(base, "/api/settings")).body.settings.autoRefresh, true)

  const saved = await postJson(base, "/api/settings", { autoRefresh: false })
  assert.equal(saved.body.settings.autoRefresh, false)
  assert.equal((await getJson(base, "/api/settings")).body.settings.autoRefresh, false)
})

test("startWorkspace without injected runtime imports core, forwards baseUrl, and keeps host autoRefresh across port persistence", async (t) => {
  const dir = tempDir(t)
  const staticDir = staticFixture(t)
  const port = await findConsecutiveFree(1)
  const calls = []
  const workspace = await startWorkspace(
    { directory: dir },
    {
      directory: dir,
      port,
      staticDir,
      autoRefresh: true,
      baseUrl: "https://alt-model.test/v1",
      platformBaseUrl: "https://alt-platform.test",
      log: { warn() {} },
      fetchImpl: async (url) => { calls.push(String(url)); return Response.json({ success: true, data: {} }) },
    },
  )
  assert.equal(workspace.ok, true)
  const base = `http://127.0.0.1:${workspace.port}`
  const state = await getJson(base, "/api/state")
  assert.equal(state.status, 200)
  assert.equal(state.body.modelBaseUrl, "https://alt-model.test/v1")
  assert.equal(state.body.platformBaseUrl, "https://alt-platform.test")
  assert.equal(state.body.settings.autoRefresh, true)
  const settingsFile = JSON.parse(readFileSync(join(dir, "quwork-plus-settings.json"), "utf8"))
  assert.equal(settingsFile.port, workspace.port)
  assert.equal(settingsFile.autoRefresh, undefined)
  assert.equal((await getJson(base, "/api/settings")).body.settings.autoRefresh, true)
  assert.equal(calls.length, 0)
  await workspace.close()
})

test("startWorkspace reports failure when all three candidate ports are occupied", async (t) => {
  const fx = setup(t)
  const staticDir = staticFixture(t)
  const start = await findConsecutiveFree(3)
  const blockers = []
  for (let i = 0; i < 3; i += 1) blockers.push(await occupy(start + i))
  t.after(() => Promise.all(blockers.map(closeNet)))
  const result = await startWorkspace({}, { runtime: fx.runtime, directory: fx.dir, port: start, staticDir, log: { warn() {} } })
  assert.equal(result.ok, false)
  assert.equal(result.port, 0)
  assert.equal(typeof result.reason, "string")
  assert.equal(typeof result.close, "function")
  await result.close()
})
