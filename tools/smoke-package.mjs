import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const highPort = () => new Promise((resolve, reject) => {
  const probe = net.createServer()
  probe.once("error", reject)
  probe.listen(0, "127.0.0.1", () => {
    const port = probe.address().port
    probe.close(() => (port > 4492 ? resolve(port) : highPort().then(resolve, reject)))
  })
})

const sourceManifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const archive = resolve(process.argv[2] ?? `artifacts/${sourceManifest.name}-${sourceManifest.version}.tgz`)
const temporary = mkdtempSync(join(tmpdir(), "quwork-plus-packed-"))
const extracted = join(temporary, "extracted")
const directory = join(temporary, "accounts")
mkdirSync(extracted)
mkdirSync(directory)
let workspace
let calls = 0
const fetchImpl = async (url) => {
  calls += 1
  if (new URL(url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "offline-model" }] })
  return Response.json({ success: true, data: { points_entitlement: { total_points: "37.50" } } })
}
try {
  execFileSync("tar", ["-xf", archive, "-C", extracted], { timeout: 10000 })
  const root = join(extracted, "package")
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  assert.equal(manifest.name, "magpie-quwork-plus")
  const entry = await import(pathToFileURL(join(root, manifest.main)))
  assert.deepEqual(Object.keys(entry).sort(), ["QuWorkPlusPlugin", "QuWorkPlusWorkspace"])
  const hooks = await entry.QuWorkPlusPlugin({ directory }, { fetchImpl })
  assert.equal(hooks.auth.provider, "quwork-plus")
  assert.equal(hooks.auth.methods.length, 5)
  const config = {}
  hooks.config(config)
  assert.ok(config.provider["quwork-plus"])
  const port = await highPort()
  workspace = await entry.QuWorkPlusWorkspace({ directory }, { port, fetchImpl })
  assert.equal(workspace.ok, true)
  assert.equal(workspace.port, port)
  const base = `http://127.0.0.1:${workspace.port}`
  const get = async (path) => (await fetch(base + path)).json()
  const post = async (path, body) => (await fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })).json()
  for (const asset of ["/", "/workspace.js", "/workspace.css"]) {
    const response = await fetch(base + asset)
    assert.equal(response.status, 200)
    assert.ok((await response.text()).length > 100)
  }
  const initial = await get("/api/state")
  assert.equal(initial.inviteCode, "440597")
  assert.equal(calls, 0)
  const imported = await post("/api/accounts/import", {
    text: JSON.stringify({ llmToken: "offline-packed-model", token: "offline-packed-platform", accountId: "离线包验收" }),
  })
  assert.equal(imported.imported, 1)
  const state = await get("/api/state")
  const keys = [state.accounts[0].key]
  assert.equal(calls, 0)
  const credits = await post("/api/execute", { action: "credits", keys })
  assert.equal(credits.results[0].data.total_points, "37.50")
  const models = await post("/api/execute", { action: "models", keys })
  assert.equal(models.results[0].data.count, 1)
  assert.equal(calls, 2)
  console.log(JSON.stringify({ ok: true, archive, package: `${manifest.name}@${manifest.version}`,
    extractedEntryLoaded: true, httpAssets: 3, initialUpstreamCalls: 0, mockedUpstreamCalls: calls,
    verified: ["host hooks", "workspace socket", "import", "credits", "model refresh"], realPlatformRequests: 0 }, null, 2))
} finally {
  await workspace?.close()
  rmSync(temporary, { recursive: true, force: true })
}
