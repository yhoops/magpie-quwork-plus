import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { QuWorkPlusPlugin } from "../plugin.mjs"

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

test("discovery metadata includes searchable keywords, repository, icon and localized summaries", () => {
  assert.equal(manifest.repository.url, "git+https://github.com/yhoops/magpie-quwork-plus.git")
  for (const word of ["opencode", "auth", "magpie", "magpie-plugin"]) assert.ok(manifest.keywords.includes(word))
  assert.equal(manifest.magpie.icon, "https://raw.githubusercontent.com/yhoops/magpie-quwork-plus/main/assets/readme/logo.svg")
  assert.ok(existsSync(new URL("../assets/readme/logo.svg", import.meta.url)))
  assert.ok(manifest.files.includes("assets/readme"))
  assert.ok(Buffer.byteLength(manifest.magpie.name) <= 80)
  for (const language of ["zh", "en"]) {
    const summary = manifest.magpie.summary[language]
    assert.ok(summary.length > 0 && Buffer.byteLength(summary) <= 300)
    assert.doesNotMatch(summary, /[\r\n]/)
  }
  for (const hook of ["postinstall", "install", "prepare"]) assert.equal(manifest.scripts[hook], undefined)
})

test("provider config fills API defaults without replacing existing user configuration", async () => {
  const hooks = await QuWorkPlusPlugin({}, {
    fetchImpl: async () => { throw new Error("Configuration must not access the platform") },
    readLocal: () => { throw new Error("Configuration must not read local credentials") },
  })
  const empty = {}
  hooks.config(empty)
  assert.equal(empty.provider["quwork-plus"].npm, "@ai-sdk/openai-compatible")
  assert.equal(empty.provider["quwork-plus"].api, "https://llm.quwork.cn/v1")
  const provider = {
    name: "Custom", npm: "custom-adapter", api: "https://custom.invalid/v1",
    baseURL: "https://custom.invalid/v1", options: { baseURL: "https://custom.invalid/v1", timeout: 123 },
    models: { custom: { name: "Custom model" } },
  }
  const before = structuredClone(provider)
  const options = provider.options
  const other = { name: "Unrelated" }
  const config = { provider: { "quwork-plus": provider, other } }
  assert.equal(hooks.config(config), undefined)
  assert.strictEqual(config.provider["quwork-plus"], provider)
  assert.strictEqual(provider.options, options)
  assert.strictEqual(config.provider.other, other)
  assert.deepEqual(provider, before)
})
