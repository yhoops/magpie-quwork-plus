import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { codeLines } from "../tools/size-audit.mjs"

test("size audit uses recorded measurements without reference source directories", () => {
  const script = fileURLToPath(new URL("../tools/size-audit.mjs", import.meta.url))
  const output = execFileSync(process.execPath, [script, "--baseline-only"], { encoding: "utf8", timeout: 10000 })
  assert.deepEqual(JSON.parse(output), {
    fileCount: 27, bytes: 302473, physicalLines: 7015, nonblankLines: 6403, codeLines: 4224,
  })
})

test("size count excludes blank and comment-only lines", () => {
  const source = ["// header", "", "const a = 1 // trailing", "/* block", "still block */", "const b = 2", ""].join("\n")
  assert.equal(codeLines(source), 2)
})

test("size count keeps comment delimiters inside strings", () => {
  assert.equal(codeLines('const a = "https://example.invalid/a/*literal*/"\nconst b = 2\n'), 2)
})

test("size count keeps multiline template content and inline HTML", () => {
  assert.equal(codeLines("const a = `first\nsecond`\n<!-- note\nignored -->\n<div>x</div>\n"), 3)
})

test("size count handles quotes inside regular expressions", () => {
  assert.equal(codeLines('const a = /[\'"/]/g\n// ignored\nconst b = 2\n'), 2)
})

test("size count treats CRLF and code next to block comments equally", () => {
  assert.equal(codeLines("/* note */ const a = 1\r\n\r\n/* next */\r\nconst b = 2"), 2)
})
