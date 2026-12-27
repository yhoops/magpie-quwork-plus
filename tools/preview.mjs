import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeRuntime } from "../core/runtime.mjs"
import { createWorkspace } from "../console/server.mjs"

const port = Number(process.argv[2] ?? 14492)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid preview port")
const directory = mkdtempSync(join(tmpdir(), "quwork-plus-demo-"))
let requests = 0
const demo = {
  "/api/user/self": { points_entitlement: { total_points: "128.50", permanent_points: "100.00", limited_points: "28.50" } },
  "/api/user/invite/summary": { invite_code: "440597", invited_count: 2, points: 40 },
  "/api/user/invite/records": { list: [{ id: "demo-1", created_at: "2026-12-26", points: 20 }], total: 1, page: 1, page_size: 10 },
  "/api/user/activate": { message: "离线演示：绑定操作未发送到平台" },
  "/api/user/daily-reward/status": { can_claim: true, claimed: false, points: 5, consecutive_days: 3 },
  "/api/user/daily-reward/claim": { granted: 5, points: 5, consecutive_days: 4 },
  "/api/user/benefit/monthly-gifts": { list: [{ name: "离线示例权益", status: "仅演示" }] },
  "/api/user/benefit/redeem": { message: "离线演示：订单未发送到平台" },
  "/api/oauth/wechat": { wechat_token: ["offline", "demo", "wechat"].join("-") },
  "/api/user/wechat/bind": { message: "离线演示：没有绑定真实微信" },
}
const runtime = makeRuntime({
  directory,
  openExternal: async () => console.log("[demo] external browser navigation disabled"),
  fetchImpl: async (url) => {
    requests += 1
    const path = new URL(String(url)).pathname
    console.log(`[demo] mock request ${requests}: ${path}; no external network`)
    if (path.endsWith("/models")) {
      return Response.json({ data: [{ id: "demo-model", name: "离线演示模型" }] })
    }
    if (!(path in demo)) return Response.json({ success: false, message: "离线预览不支持此操作" }, { status: 400 })
    return Response.json({ success: true, data: demo[path] })
  },
})
const modelTokenA = ["offline", "demo", "model", "a"].join("-")
const platformTokenA = ["offline", "demo", "platform", "a"].join("-")
const modelTokenB = ["offline", "demo", "model", "b"].join("-")
const first = runtime.store.put({ llmToken: modelTokenA, token: platformTokenA, accountId: "离线演示 A" })
const second = runtime.store.put({ llmToken: modelTokenB, accountId: "离线演示 B" })
runtime.store.write("cache", {
  [first]: { at: Date.now(), credits: demo["/api/user/self"].points_entitlement,
    invite: demo["/api/user/invite/summary"], reward: demo["/api/user/daily-reward/status"] },
  [second]: { at: Date.now(), credits: null },
})
runtime.store.write("settings", { port, autoRefresh: false, concurrency: 2, historyPages: 3 })

const managedPort = process.argv.includes("--managed") ? port : undefined
const server = createWorkspace({ runtime, directory, managedPort })
let cleaned = false
function cleanup() {
  if (!cleaned) rmSync(directory, { recursive: true, force: true })
  cleaned = true
}
function stop() {
  server.close(() => { cleanup(); process.exit(0) })
  server.closeAllConnections()
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
process.once("exit", cleanup)
server.once("error", (error) => { console.error(error.message); cleanup(); process.exitCode = 1 })
server.listen(port, "127.0.0.1", () => {
  console.log(`[demo] QuWork Plus ready at http://127.0.0.1:${port}`)
  console.log("[demo] Temporary demo accounts only. All platform responses are local fixtures.")
})
