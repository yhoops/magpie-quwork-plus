import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import net from "node:net"

import { makeRuntime } from "../core/runtime.mjs"
import { startWorkspace } from "../console/server.mjs"

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function staticFixture(t) {
  const dir = tempDir(t, "quwork-plus-int-static-")
  writeFileSync(join(dir, "workspace.html"), "<!doctype html><title>Integration Workspace</title>")
  writeFileSync(join(dir, "workspace.js"), "export const marker = 1\n")
  writeFileSync(join(dir, "workspace.css"), "body{}\n")
  return dir
}

async function getJson(base, path) {
  const response = await fetch(`${base}${path}`)
  return { status: response.status, body: await response.json() }
}

async function postJson(base, path, body = {}) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

async function waitTask(base, id) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const { body } = await getJson(base, `/api/tasks/${id}`)
    if (body.running === false) return body
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("task did not finish")
}

function headerObject(headers) {
  const out = {}
  if (headers instanceof Headers) for (const [key, value] of headers.entries()) out[key.toLowerCase()] = value
  else for (const [key, value] of Object.entries(headers ?? {})) out[key.toLowerCase()] = value
  return out
}

function serve(page = 1) {
  return Response.json({
    success: true,
    data: {
      list: [{ id: `record-page-${page}` }],
      total: 1,
      page,
      page_size: 10,
    },
  })
}

test("server and real core runtime work together end to end with mocked fetch only", async (t) => {
  const directory = tempDir(t, "quwork-plus-int-")
  const staticDir = staticFixture(t)
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    calls.push({ url: String(url), path: parsed.pathname, search: parsed.searchParams, method: init.method ?? "GET", headers: headerObject(init.headers), body: init.body })
    if (parsed.pathname.endsWith("/api/user/self")) {
      return Response.json({ success: true, data: { points_entitlement: { total_points: "12.34", permanent_points: "10.00" } } })
    }
    if (parsed.pathname.endsWith("/api/user/activate")) return Response.json({ success: true, data: { message: "绑定成功" } })
    if (parsed.pathname.endsWith("/api/user/benefit/redeem")) return Response.json({ success: true, data: { message: "兑换成功" } })
    if (parsed.pathname.endsWith("/api/user/invite/records")) {
      return serve(Number(parsed.searchParams.get("page") || 1))
    }
    if (parsed.pathname.endsWith("/api/oauth/wechat")) return Response.json({ success: true, data: { wechat_token: "wt-1" } })
    if (parsed.pathname.endsWith("/api/user/wechat/bind")) return Response.json({ success: true, data: { message: "绑定成功" } })
    return Response.json({ success: true, data: {} })
  }
  const runtime = makeRuntime({
    directory,
    platformBaseUrl: "https://platform.test",
    modelBaseUrl: "https://model.test/v1",
    fetchImpl,
    log: { warn() {} },
  })
  const keyA = runtime.store.put({ llmToken: "llm-a", token: "tok-a", phone: "13800000001" })
  const keyB = runtime.store.put({ llmToken: "llm-b", token: "tok-b", phone: "13800000002" })
  assert.equal(keyA, "quwork-plus")
  assert.equal(keyB, "quwork-plus#1")

  const workspace = await startWorkspace({ directory }, { runtime, directory, port: 0, staticDir, log: { warn() {} }, fetchImpl })
  assert.equal(workspace.ok, true)
  const base = `http://127.0.0.1:${workspace.port}`
  t.after(() => workspace.close())

  const state = await getJson(base, "/api/state")
  assert.equal(state.status, 200)
  assert.deepEqual(state.body.accounts.map((account) => account.key), [keyA, keyB])
  assert.equal(state.body.modelBaseUrl, "https://model.test/v1")
  assert.equal(state.body.platformBaseUrl, "https://platform.test")
  assert.equal(state.body.inviteCode, "440597")
  assert.equal(JSON.stringify(state.body).includes("tok-a"), false)
  assert.equal(JSON.stringify(state.body).includes("llm-a"), false)
  assert.equal(calls.length, 0)

  const credits = await postJson(base, "/api/execute", { action: "credits", keys: [keyA] })
  assert.equal(credits.status, 200)
  const creditCall = calls.find((call) => call.path.endsWith("/api/user/self"))
  assert.ok(creditCall)
  assert.equal(creditCall.url, "https://platform.test/api/user/self")
  assert.equal(creditCall.method, "GET")
  assert.equal(creditCall.headers.authorization, "Bearer tok-a")
  assert.equal(creditCall.headers["x-qurwork-version"], undefined, "credits must keep version:false")
  assert.equal(creditCall.headers["x-qurwork-env"], undefined)
  assert.deepEqual(credits.body.results[0].data, { total_points: "12.34", permanent_points: "10.00" })

  const bind = await postJson(base, "/api/execute", { action: "bind", keys: [keyA], code: "777888" })
  const bindCall = calls.find((call) => call.path.endsWith("/api/user/activate"))
  assert.ok(bindCall)
  assert.equal(bindCall.headers["x-qurwork-version"], "1.7.5")
  assert.equal(bindCall.headers["x-qurwork-env"], "prod")
  const bindBody = JSON.parse(bindCall.body)
  assert.equal(bindBody.invite_code, "777888")
  assert.equal(bindBody.device_uuid, "")
  assert.equal(typeof bindBody.device_identifier, "string")
  assert.ok(bindBody.device_identifier.length > 0)
  assert.equal(bind.body.results[0].ok, true)

  const redeem = await postJson(base, "/api/execute", { action: "redeem", keys: [keyA], orderId: "9223372036854775807" })
  const redeemCall = calls.find((call) => call.path.endsWith("/api/user/benefit/redeem"))
  assert.ok(redeemCall)
  assert.equal(redeemCall.headers["content-type"], "application/json")
  assert.equal(redeemCall.body, "{\"order_id\":9223372036854775807}")
  assert.equal(redeem.body.results[0].ok, true)
  assert.equal(redeem.body.results[0].message, "兑换成功")

  const started = await postJson(base, "/api/history", { keys: [keyA], pages: 2 })
  const final = await waitTask(base, started.body.taskId)
  assert.equal(final.done, 1)
  assert.deepEqual(final.result[0], { key: keyA, ok: true, data: [{ id: "record-page-1" }] })
  const recordCalls = calls.filter((call) => call.path.endsWith("/api/user/invite/records"))
  assert.equal(recordCalls.length, 1)
  assert.equal(recordCalls[0].search.get("page"), "1")
  assert.equal(recordCalls[0].search.get("page_size"), "10")
  assert.equal(recordCalls[0].headers.authorization, "Bearer tok-a")

  const wechatStart = await postJson(base, "/api/wechat/start", { key: keyA })
  const stateToken = new URL(wechatStart.body.url).searchParams.get("state")
  const finished = await postJson(base, "/api/wechat/finish", {
    key: keyA,
    callbackUrl: `https://llm.rrzu.com/oauth/wechat?code=wx-code&state=${stateToken}`,
  })
  assert.deepEqual(finished.body, { ok: true, message: "绑定成功" })
  const oauthCall = calls.find((call) => call.path.endsWith("/api/oauth/wechat"))
  assert.ok(oauthCall)
  assert.equal(oauthCall.search.get("code"), "wx-code")
  assert.equal(oauthCall.search.get("platform"), "qurvis")
  assert.equal(oauthCall.search.get("state"), stateToken)
  assert.equal(oauthCall.headers.authorization, undefined)
  const wechatBindCall = calls.find((call) => call.path.endsWith("/api/user/wechat/bind"))
  assert.equal(wechatBindCall.headers.authorization, "Bearer tok-a")
  assert.deepEqual(JSON.parse(wechatBindCall.body), { wechat_token: "wt-1" })

  const importText = JSON.stringify([
    { llmToken: "llm-c", token: "tok-c", phone: "13900000000" },
    { llmToken: "llm-a", token: "dup" },
  ])
  const imported = await postJson(base, "/api/accounts/import", { text: importText })
  assert.equal(imported.status, 200)
  assert.equal(imported.body.ok, true)
  assert.equal(imported.body.imported, 1)
  assert.equal(imported.body.errors.length, 1)
  assert.match(imported.body.errors[0], /已存在|导入/)
  const afterImport = await getJson(base, "/api/state")
  assert.equal(afterImport.body.accounts.length, 3)
  assert.equal(afterImport.body.accounts.some((account) => account.phone === "13900000000"), true)

  const removed = await postJson(base, "/api/accounts/delete", { keys: [keyB, "quwork"] })
  assert.deepEqual(removed.body, { ok: true, removed: 1 })
  const afterDelete = await getJson(base, "/api/state")
  assert.equal(afterDelete.body.accounts.some((account) => account.key === keyB), false)

  const saved = await postJson(base, "/api/settings", { concurrency: 3, historyPages: 2 })
  assert.equal(saved.body.ok, true)
  const settingsBack = await getJson(base, "/api/settings")
  assert.deepEqual(settingsBack.body.settings, { port: 4492, autoRefresh: false, concurrency: 3, historyPages: 2 })
})

async function canListen(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once("error", () => resolve(false))
    server.once("listening", () => server.close(() => resolve(true)))
    server.listen(port, "127.0.0.1")
  })
}

async function freePort() {
  for (let port = 48000 + Math.floor(Math.random() * 4000); port < 60000; port += 1) {
    if (await canListen(port)) return port
  }
  throw new Error("no free port")
}

test("startWorkspace default runtime path forwards baseUrl and serves real UI static files", async (t) => {
  const directory = tempDir(t, "quwork-plus-int-default-")
  const port = await freePort()
  const calls = []
  const workspace = await startWorkspace(
    { directory },
    {
      directory,
      port,
      baseUrl: "https://alt-model.test/v1",
      platformBaseUrl: "https://alt-platform.test",
      log: { warn() {} },
      fetchImpl: async (url) => {
        calls.push(String(url))
        return Response.json({ success: true, data: {} })
      },
    },
  )
  assert.equal(workspace.ok, true)
  t.after(() => workspace.close())
  const base = `http://127.0.0.1:${workspace.port}`
  const state = await getJson(base, "/api/state")
  assert.equal(state.body.modelBaseUrl, "https://alt-model.test/v1")
  assert.equal(state.body.platformBaseUrl, "https://alt-platform.test")
  assert.equal(calls.length, 0)

  const html = await fetch(`${base}/`)
  assert.equal(html.status, 200)
  assert.match(String(html.headers.get("content-type")), /text\/html/)
  const htmlText = await html.text()
  assert.match(htmlText, /workspace\.js/)
  const js = await fetch(`${base}/workspace.js`)
  assert.equal(js.status, 200)
  assert.match(String(js.headers.get("content-type")), /javascript/)
  const css = await fetch(`${base}/workspace.css`)
  assert.equal(css.status, 200)
  assert.match(String(css.headers.get("content-type")), /text\/css/)
})
