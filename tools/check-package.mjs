import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const npm = process.env.npm_execpath
assert.ok(npm, "Run with npm run verify:package")
const output = execFileSync(process.execPath, [npm, "pack", "--dry-run", "--json"], {
  cwd: root,
  encoding: "utf8",
  windowsHide: true,
  timeout: 60_000,
})
const [pack] = JSON.parse(output)
assert.equal(pack.name, "magpie-quwork-plus")
const paths = new Set(pack.files.map((file) => file.path))
const required = ["package.json", "plugin.mjs", "core/runtime.mjs", "console/server.mjs",
  "console/workspace.html", "console/workspace.js", "console/workspace.css",
  "console/entry.html", "console/bridge.js", "assets/readme/logo.svg", "README.md", "VALIDATION.md", "NOTICE", "LICENSE"]
for (const path of required) assert.ok(paths.has(path), `Missing packed file: ${path}`)
for (const path of paths) {
  assert.ok(!/(^|\/)(?:\.git|\.upstream-magpie-quwork|magpie-quwork|tests|tools|artifacts)(?:\/|$)/.test(path),
    `Reference or development file in package: ${path}`)
  assert.ok(!/(?:plugin-auth|quwork-plus-(?:cache|settings|models-cache))\.json$/.test(path),
    `Private configuration in package: ${path}`)
  if (!path.endsWith(".mjs") && !path.endsWith(".js")) continue
  const source = readFileSync(join(root, path), "utf8")
  const imports = source.matchAll(/(?:from\s*|import\s*\(\s*)["'](\.[^"']+)["']/g)
  for (const [, specifier] of imports) {
    const dependency = posix.normalize(posix.join(posix.dirname(path), specifier))
    assert.ok(paths.has(dependency), `Unpacked dependency: ${path} -> ${dependency}`)
  }
}
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0)
assert.equal(manifest.magpie.page.service.port, 4492)
assert.equal(manifest.magpie.page.file, "console/entry.html")
console.log(JSON.stringify({ ok: true, package: `${pack.name}@${pack.version}`, files: paths.size,
  unpackedBytes: pack.unpackedSize, runtimeDependencies: 0 }, null, 2))
