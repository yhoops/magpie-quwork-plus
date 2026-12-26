import { readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { pick, toMillis } from "./config.mjs"

export function defaultPaths(env = {}) {
  const home = String(env.home ?? env.env?.USERPROFILE ?? homedir())
  const appData = String(env.appData ?? env.env?.APPDATA ?? globalThis.process?.env?.APPDATA ?? join(home, "AppData", "Roaming"))
  const appDir = join(appData, "qurwork-desktop")
  return { sqlite: join(appDir, "qurwork-desktop.sqlite"), credentialsYaml: join(home, ".qurwork-desktop-dsh", ".dsh", ".credentials.yaml"), leveldb: join(appDir, "Local Storage", "leveldb"), appData, appDir }
}

export function yamlValue(text, key) {
  const m = new RegExp(`^\\s*["']?${key}["']?\\s*:\\s*(.+)$`, "m").exec(String(text ?? ""))
  return m ? String(m[1] ?? "").trim().replace(/^["']|["']$/g, "") : ""
}

function parseAt(text, start) {
  let depth = 0, inString = false, escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === "{") depth += 1
    else if (ch === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1))
      } catch {
        return null
      }
    }
  }
  return null
}

function findSessionObject(text) {
  for (const key of ['"llmToken"', '"llm_token"', '"accessToken"', '"access_token"']) {
    for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + key.length)) {
      const start = text.lastIndexOf("{", at)
      const obj = start >= 0 ? parseAt(text, start) : null
      if (obj) return obj
    }
  }
  return null
}

export function parseSessionFromSqlite(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "")
  const obj = findSessionObject(text)
  if (!obj) return { llmToken: "", accessToken: "", expiresAt: 0, updatedAt: 0 }
  return {
    llmToken: pick(obj.llmToken) || pick(obj.llm_token),
    accessToken: pick(obj.accessToken) || pick(obj.access_token) || pick(obj.token),
    expiresAt: Number(obj.expiresAt ?? obj.expires_at ?? obj.expire) || 0,
    updatedAt: toMillis(obj.updatedAt ?? obj.updated_at ?? obj.lastUpdatedAt),
  }
}

const fileMtime = (file, stat) => {
  try { return Number((typeof stat === "function" ? stat(file) : statSync(file))?.mtimeMs) || 0 } catch { return 0 }
}
const isDir = (p) => {
  try { return statSync(p).isDirectory() } catch { return false }
}

export function browserProfileDirs(opts = {}) {
  const env = opts.env ?? globalThis.process?.env ?? {}
  const platform = String(opts.platform ?? globalThis.process?.platform ?? "win32")
  const home = String(opts.home ?? homedir()), exists = typeof opts.exists === "function" ? opts.exists : isDir
  const local = String(env.LOCALAPPDATA ?? ""), roaming = String(env.APPDATA ?? ""), app = join(home, "Library", "Application Support")
  const bases =
    platform === "win32"
      ? [[local, "Google\\Chrome\\User Data"], [local, "Microsoft\\Edge\\User Data"], [local, "BraveSoftware\\Brave-Browser\\User Data"], [roaming, "Opera Software\\Opera Stable", true]]
      : platform === "darwin"
        ? [[app, "Google\\Chrome"], [app, "Microsoft Edge"], [app, "BraveSoftware\\Brave-Browser"]]
        : [[join(home, ".config"), "google-chrome"], [join(home, ".config"), "microsoft-edge"], [join(home, ".config"), "chromium"]]
  const out = []
  for (const [root, rel, opera] of bases) {
    const base = root ? join(root, ...rel.split("\\")) : ""
    if (!base || !exists(base)) continue
    if (opera) {
      out.push(base)
      continue
    }
    let names = []
    try {
      names = readdirSync(base) ?? []
    } catch {
      names = []
    }
    for (const name of names.map(String)) if ((name === "Default" || /^Profile \d+$/.test(name)) && exists(join(base, name))) out.push(join(base, name))
  }
  return out
}

const credentialOf = (source, session, file, stat) => ({
  ok: true, llmToken: session.llmToken, token: session.accessToken, phone: "", uid: "",
  expire: session.expiresAt ? Math.round(session.expiresAt / 1000) : 0, source,
  sessionUpdatedAt: session.updatedAt, fileMtime: fileMtime(file, stat), hasPlatformToken: Boolean(pick(session.accessToken)),
})

export function readFromBrowserProfiles(opts = {}) {
  const dirs = opts.dirs ?? browserProfileDirs(opts)
  const readDir = typeof opts.readDir === "function" ? opts.readDir : (d) => readdirSync(d)
  const readFile = typeof opts.readFile === "function" ? opts.readFile : (p) => readFileSync(p)
  const found = []
  for (const profile of dirs) {
    const ldb = join(profile, "Local Storage", "leveldb")
    let names
    try {
      names = (readDir(ldb) ?? []).map(String).filter((n) => /\.(log|ldb)$/.test(n)).sort()
    } catch {
      continue
    }
    for (const name of names) {
      const file = name.includes("/") || name.includes("\\") ? name : join(ldb, name)
      let text
      try {
        const raw = readFile(file)
        text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "")
      } catch {
        continue
      }
      const session = parseSessionFromSqlite(text)
      if (!session.llmToken) continue
      const hit = credentialOf(`browser:${String(profile).split(/[\\/]/).slice(-2).join("/")}`, session, file, opts.stat)
      found.push({ hinted: /quwork|rrzu/i.test(text), mtime: hit.fileMtime, hit })
    }
  }
  if (!found.length) return { ok: false, error: "没在浏览器里找到 QuWork 登录态：请在浏览器打开 quwork.cn 完成登录后重试" }
  found.sort((a, b) => (a.hinted !== b.hinted ? (a.hinted ? -1 : 1) : b.mtime - a.mtime))
  return found[0].hit
}

export function readLocalCredential(opts = {}) {
  const paths = opts.paths ?? defaultPaths({ home: opts.home, appData: opts.appData, env: opts.env })
  const readFile = typeof opts.readFile === "function" ? opts.readFile : (p) => readFileSync(p)
  const readDir = typeof opts.readDir === "function" ? opts.readDir : (d) => readdirSync(d)
  const stat = typeof opts.stat === "function" ? opts.stat : undefined
  try {
    const explicit = opts.browser === true || Array.isArray(opts.dirs) || [opts.platform, opts.env, opts.home, opts.exists].some((v) => v !== undefined) || (opts.paths === undefined && opts.readFile === undefined)
    let fromBrowser
    if (typeof opts.readBrowser === "function") fromBrowser = opts.readBrowser({ ...opts })
    else if (explicit && opts.browser !== false) {
      const dirs = opts.dirs ?? browserProfileDirs({ env: opts.env, platform: opts.platform, home: opts.home, exists: opts.exists })
      if (dirs?.length) fromBrowser = readFromBrowserProfiles({ dirs, readFile, readDir, stat })
    }
    if (fromBrowser && typeof fromBrowser.then !== "function" && fromBrowser.ok) return fromBrowser
  } catch {
    /* unreadable browser profiles fall through */
  }
  const attempts = [
    () => { const s = parseSessionFromSqlite(readFile(paths.sqlite)); return s.llmToken && credentialOf("sqlite", s, paths.sqlite, stat) },
    () => {
      const text = String(readFile(paths.credentialsYaml) ?? "")
      const llmToken = yamlValue(text, "QURIVS_LLM_API_KEY") || yamlValue(text, "DEEPSEEK_API_KEY")
      return llmToken ? { ...credentialOf("credentials-yaml", { llmToken, accessToken: "", expiresAt: 0, updatedAt: 0 }, paths.credentialsYaml, stat), hasPlatformToken: false } : null
    },
    () => {
      const files = (readDir(paths.leveldb) ?? []).map(String).filter((n) => /\.(log|ldb)$/.test(n)).sort().map((n) => (n.includes("/") || n.includes("\\") ? n : join(paths.leveldb, n)))
      for (const file of files) {
        try {
          const s = parseSessionFromSqlite(readFile(file))
          if (s.llmToken) return credentialOf("leveldb", s, file, stat)
        } catch {
          /* locked or unreadable file */
        }
      }
      return null
    },
  ]
  for (const attempt of attempts) {
    try { const cred = attempt(); if (cred) return cred } catch { /* try next source */ }
  }
  return { ok: false, error: "没在本机找到已登录的 QuWork 会话：请在 QuWork 客户端登录一次，或改用「粘贴 llm_token」" }
}

export function isNewCredential(got, baseline) {
  const token = pick(got?.llmToken)
  if (!got?.ok || !token) return false
  const base = typeof baseline === "string" ? { llmToken: baseline } : baseline ?? {}
  const newer = (key) => Number(got[key] ?? 0) > Number(base[key] ?? 0)
  return token !== pick(base.llmToken) || newer("sessionUpdatedAt") || newer("fileMtime") || (got.hasPlatformToken === true && base.hasPlatformToken !== true)
}

export async function pollForNewCredential(opts = {}) {
  const pollMs = Number.isFinite(opts.pollMs) ? opts.pollMs : 180_000
  const interval = Number.isFinite(opts.pollIntervalMs) ? opts.pollIntervalMs : 3000
  const sleep = typeof opts.sleep === "function" ? opts.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.())
  const now = typeof opts.now === "function" ? opts.now : () => Date.now()
  const deadline = now() + pollMs
  while (now() < deadline) {
    if (opts.signal?.aborted) return { ok: false, error: "登录已取消" }
    const got = opts.readLocal()
    if (isNewCredential(got, opts.baseline)) return { ok: true, cred: got }
    if (opts.signal?.aborted) return { ok: false, error: "登录已取消" }
    await sleep(interval)
  }
  return { ok: false, error: "3 分钟内没检测到新的登录状态，请确认已在客户端完成登录后重试" }
}
