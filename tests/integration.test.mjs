import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as entry from "../plugin.mjs"
import { ID, DEFAULT_INVITE, makeRuntime } from "../core/runtime.mjs"
import { createWorkspace } from "../console/server.mjs"

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), "plus-integration-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

async function serverFor(t, runtime, directory) {
  const server = createWorkspace({ runtime, directory })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    get: async (path) => (await fetch(base + path)).json(),
    post: async (path, body) => (await fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })).json(),
  }
}

test("package exposes exactly two host plugin functions and config mutates only its own provider", async (t) => {
  assert.deepEqual(Object.keys(entry).sort(), ["QuWorkPlusPlugin", "QuWorkPlusWorkspace"])
  const directory = temporary(t)
  let requests = 0
  const hooks = await entry.QuWorkPlusPlugin({ directory }, {
    fetchImpl: async () => { requests += 1; throw new Error("unexpected upstream") },
    readLocal: () => { throw new Error("must not scan credentials while constructing hooks") },
  })
  assert.equal(hooks.auth.provider, ID)
  assert.equal(hooks.provider.id, ID)
  assert.ok(Array.isArray(hooks.auth.methods))
  assert.equal(hooks.auth.methods.length, 5)
  for (const key of ["loader", "usage", "checkin", "import"]) assert.equal(typeof hooks.auth[key], "function")
  assert.equal(typeof hooks.auth.importFrom, "string")
  assert.ok(hooks.auth.icon.startsWith("data:image/"))
  const original = { name: "Original provider", options: { untouched: true } }
  const config = { provider: { quwork: original, [ID]: { name: "Custom Plus", options: { timeout: 123 } } } }
  await hooks.config(config)
  assert.strictEqual(config.provider.quwork, original)
  assert.equal(config.provider[ID].name, "Custom Plus")
  assert.equal(config.provider[ID].options.timeout, 123)
  assert.equal(config.provider[ID].baseURL, "https://llm.quwork.cn/v1")
  assert.equal(requests, 0)
})

test("real workspace and store remain isolated from existing quwork accounts", async (t) => {
  const directory = temporary(t)
  const previous = { type: "oauth", access: "legacy-model", refresh: "legacy-platform", accountId: "Legacy" }
  writeFileSync(join(directory, "plugin-auth.json"), JSON.stringify({ quwork: previous }))
  let calls = 0
  const runtime = makeRuntime({ directory, fetchImpl: async () => {
    calls += 1
    return Response.json({ success: true, data: { points_entitlement: { total_points: "42.75" } } })
  } })
  const api = await serverFor(t, runtime, directory)
  const imported = await api.post("/api/accounts/import", {
    text: JSON.stringify([{ llmToken: "plus-model", token: "plus-platform", accountId: "Plus" }]),
  })
  assert.equal(imported.imported, 1)
  const initial = await api.get("/api/state")
  assert.equal(initial.inviteCode, "440597")
  assert.equal(DEFAULT_INVITE, "440597")
  assert.equal(initial.accounts.length, 1)
  assert.ok(initial.accounts[0].key.startsWith(ID))
  const safe = JSON.stringify(initial)
  assert.ok(!safe.includes("plus-model"))
  assert.ok(!safe.includes("plus-platform"))
  assert.equal(calls, 0, "import and initial state must not call the platform")
  const refreshed = await api.post("/api/execute", { action: "credits", keys: [initial.accounts[0].key] })
  assert.equal(refreshed.results[0].ok, true)
  assert.equal(calls, 1)
  const cached = await api.get("/api/state")
  assert.equal(cached.cache[initial.accounts[0].key].credits.total_points, "42.75")
  assert.equal(calls, 1, "reading refreshed state must only read local cache")
  const nothing = await api.post("/api/execute", { action: "credits", keys: [] })
  assert.equal(nothing.results.length, 0)
  assert.equal(calls, 1, "an empty selection must never mean refresh all")
  const removed = await api.post("/api/accounts/delete", { keys: [initial.accounts[0].key, "quwork"] })
  assert.equal(removed.removed, 1)
  const file = JSON.parse(readFileSync(join(directory, "plugin-auth.json"), "utf8"))
  assert.deepEqual(file.quwork, previous)
})

test("provider loader uses the injected transport and preserves multimodal and passthrough payloads", async (t) => {
  const directory = temporary(t)
  const captured = []
  const hooks = await entry.QuWorkPlusPlugin({ directory }, { fetchImpl: async (url, init) => {
    captured.push({ url: String(url), init })
    return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  } })
  const loader = await hooks.auth.loader(async () => ({ type: "oauth", access: "model-auth" }), {})
  const messages = [{ role: "user", content: [{ type: "text", text: "Describe" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }]
  await loader.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "deepseek-flash", messages, max_tokens: 73 }),
  })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].url, "https://llm.quwork.cn/v1/chat/completions")
  const headers = new Headers(captured[0].init.headers)
  assert.equal(headers.get("authorization"), "Bearer model-auth")
  const body = JSON.parse(captured[0].init.body)
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, 73)
  assert.deepEqual(body.messages, messages)
  assert.deepEqual(body.thinking, { type: "enabled" })
  const passthrough = await entry.QuWorkPlusPlugin({ directory }, {
    bodyMode: "passthrough", fetchImpl: async (_url, init) => {
      assert.equal(init.body, '{ "stream":false, "messages":[] }')
      return new Response("ok")
    },
  })
  const direct = await passthrough.auth.loader(async () => ({ access: "model-auth" }), {})
  await direct.fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST", body: '{ "stream":false, "messages":[] }',
  })
})
