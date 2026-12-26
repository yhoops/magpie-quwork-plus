import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs"
import { resolve, join, relative, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const baseline = process.argv.slice(2).find((arg) => !arg.startsWith("--"))
const extensions = /\.(?:mjs|js|html|css)$/

function files(path) {
  if (!existsSync(path)) throw new Error(`Missing source: ${path}`)
  if (extensions.test(path)) return [path]
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name)
    return entry.isDirectory() || extensions.test(entry.name) ? files(child) : []
  })
}

// Count physical lines with a non-comment token; do not reformat or minify either side.
export function codeLines(source) {
  let mode = "code"
  let quote = ""
  let escaped = false
  let characterClass = false
  let last = "="
  let marked = false
  let count = 0
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]
    const next = source[i + 1]
    if (char === "\n") {
      if (marked) count += 1
      marked = false
      if (mode === "line") mode = "code"
      if (mode === "quote") marked = true
      continue
    }
    if (mode === "line") continue
    if (mode === "block") {
      if (char === "*" && next === "/") { mode = "code"; i += 1 }
      continue
    }
    if (mode === "html") {
      if (source.startsWith("-->", i)) { mode = "code"; i += 2 }
      continue
    }
    if (mode === "quote" || mode === "regex") {
      if (!/\s/.test(char)) marked = true
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (mode === "quote" && char === quote) { mode = "code"; last = "v" }
      else if (mode === "regex") {
        if (char === "[") characterClass = true
        else if (char === "]") characterClass = false
        else if (char === "/" && !characterClass) { mode = "code"; last = "v" }
      }
      continue
    }
    if (source.startsWith("<!--", i)) { mode = "html"; i += 3 }
    else if (char === "/" && next === "/") { mode = "line"; i += 1 }
    else if (char === "/" && next === "*") { mode = "block"; i += 1 }
    else if (char === "/" && "[(=,:;!&|?{}".includes(last)) { mode = "regex"; characterClass = false; marked = true }
    else if (["'", '"', "`"].includes(char)) { mode = "quote"; quote = char; marked = true }
    else if (!/\s/.test(char)) { marked = true; last = char }
  }
  return count + Number(marked)
}

function measure(base, entries) {
  const list = entries.flatMap((entry) => files(join(base, entry))).sort()
  const details = list.map((file) => {
    const buffer = readFileSync(file)
    const source = buffer.toString("utf8").replace(/\r\n/g, "\n")
    const lines = source.split("\n")
    if (lines.at(-1) === "") lines.pop()
    return {
      file: relative(base, file).replaceAll("\\", "/"),
      bytes: buffer.length,
      physicalLines: lines.length,
      nonblankLines: lines.filter((line) => line.trim()).length,
      codeLines: codeLines(source),
      longestLine: Math.max(0, ...lines.map((line) => line.length)),
    }
  })
  const totals = { bytes: 0, physicalLines: 0, nonblankLines: 0, codeLines: 0 }
  for (const file of details) for (const key of Object.keys(totals)) totals[key] += file[key]
  return { fileCount: details.length, ...totals, files: details }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const snapshot = JSON.parse(readFileSync(new URL("./size-baseline.json", import.meta.url), "utf8"))
  const baselineMode = baseline ? "remeasured" : "recorded"
  const before = baseline ? measure(resolve(baseline), ["index.mjs", "server.mjs", "src", "page"]) : snapshot.before
  if (process.argv.includes("--baseline-only")) {
    console.log(JSON.stringify(before, null, 2))
    process.exit(0)
  }
  const after = measure(root, ["plugin.mjs", "core", "console"])
  const comparable = ["bytes", "physicalLines", "nonblankLines", "codeLines"]
  const reduction = Object.fromEntries(comparable.map((key) => [key, Number(((1 - after[key] / before[key]) * 100).toFixed(2))]))
  const report = {
    baselineCommit: snapshot.baselineCommit,
    baselineMode,
    method: "Production JS/MJS/HTML/CSS only. Tests, docs, tooling, binaries and reference copies excluded on both sides. Physical code lines exclude whitespace and comments, not a language AST metric. Bytes include comments; files are not reformatted.",
    before,
    after,
    reductionPercent: reduction,
    targetMet: after.codeLines <= before.codeLines * 0.5 && after.bytes <= before.bytes * 0.5,
  }
  mkdirSync(join(root, "artifacts"), { recursive: true })
  writeFileSync(join(root, "artifacts", "size-report.json"), `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify({ baselineMode, before: before.codeLines, after: after.codeLines, reductionPercent: reduction,
    targetMet: report.targetMet, report: "artifacts/size-report.json" }, null, 2))
  if (!report.targetMet) process.exitCode = 1
}
