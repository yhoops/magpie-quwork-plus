import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createStore } from "../core/store.mjs"

test("account deletion and token refresh never report persistence success when writes are denied", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "quwork-plus-write-failure-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = createStore(directory)
  const key = store.put({ llmToken: "offline-model", token: "offline-platform", expire: 1800000000 })
  const file = join(directory, "plugin-auth.json")
  const before = readFileSync(file, "utf8")
  const storeUrl = new URL("../core/store.mjs", import.meta.url)
  const sourceRoot = fileURLToPath(new URL("../", import.meta.url))
  const script = `
    import assert from "node:assert/strict";
    import { createStore } from ${JSON.stringify(storeUrl.href)};
    const store = createStore(${JSON.stringify(directory)});
    assert.equal(store.list().length, 1);
    assert.throws(() => store.remove([${JSON.stringify(key)}]), /账号未删除/);
    assert.deepEqual(store.updateToken("offline-model", "new-offline-platform", 1900000000), { ok: false, reason: "write-failed" });
    assert.throws(() => store.put({ llmToken: "second-offline-model" }), /无法写入/);
  `
  execFileSync(process.execPath, ["--permission", `--allow-fs-read=${sourceRoot}`, `--allow-fs-read=${directory}`, "--input-type=module", "--eval", script], { encoding: "utf8", timeout: 10000 })
  assert.equal(readFileSync(file, "utf8"), before)
})
