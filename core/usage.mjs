import { EXHAUSTED_REST_MS, NOTE_PREFIX, QUOTA_PREFIX, STOP_PREFIX, fmtPoints, num, pick, warnWith } from "./config.mjs"

export function entitlementOf(body) {
  const d = body?.data ?? body ?? {}, p = d?.points_entitlement ?? {}
  return {
    total: num(p.total_points) ?? num(d.points) ?? num(d.amount),
    permanent: num(p.permanent_points),
    limited: num(p.limited_points),
    used: num(d.used_quota),
    subscription: p.active_subscription ?? null,
  }
}

export function pointsOf(body) {
  const d = body?.data ?? body ?? {}
  for (const key of ["points", "point", "quota", "balance", "score", "remain_points", "remaining_points"]) {
    const n = Number(d?.[key])
    if (Number.isFinite(n) && n >= 0) return Math.floor(n)
  }
  return null
}

export function windowsFromSelf(body, nowMs = Date.now()) {
  const e = entitlementOf(body)
  if (e.total === undefined) return null
  const windows = [
    { name: `${QUOTA_PREFIX}平台积分`, balance: Number(e.total), unit: "积分", display: `${fmtPoints(e.total)} 积分` },
  ]
  if (Number(e.total) <= 0 && !e.subscription) {
    windows.push({ name: `${STOP_PREFIX}额度耗尽`, used: 100, limit: 100, resetsAt: new Date(nowMs + EXHAUSTED_REST_MS).toISOString(), display: "积分已用完，充值后自动恢复" })
  }
  if (e.permanent !== undefined) windows.push({ name: `${QUOTA_PREFIX}永久积分`, aside: true, display: fmtPoints(e.permanent) })
  if (e.limited !== undefined) windows.push({ name: `${QUOTA_PREFIX}受限积分`, aside: true, display: fmtPoints(e.limited) })
  if (e.subscription) {
    const sub = e.subscription
    const label = typeof sub === "string" ? sub : String(sub?.name ?? sub?.title ?? sub?.plan_name ?? sub?.display_name ?? "有")
    windows.push({ name: `${NOTE_PREFIX}订阅 ${label}`, aside: true, display: label })
  }
  return { windows }
}

const note = (reason, display) => ({ windows: [{ name: `${NOTE_PREFIX}额度不可读（${reason}）`, aside: true, display }] })

export function createUsage({ platform, log, now }) {
  const warn = warnWith(log)
  return async function usage(auth = {}) {
    const token = pick(auth?.token) || pick(auth?.refresh), llmToken = pick(auth?.llmToken) || pick(auth?.access)
    const account = pick(auth?.accountId) || pick(auth?.metadata?.nickname) || pick(auth?.metadata?.phone) || "该账号"
    if (!llmToken) return note("缺少 llmToken", "缺少 llmToken，无法调用模型")
    if (!token) return note("没有平台 token", `${account}只配置了模型 token，读不到平台积分（补一个平台 token 即可显示）`)
    try {
      const r = await platform("/api/user/self", { token, method: "GET", version: false })
      if (!r.ok) {
        if (r.status === 0) {
          warn(`quwork-plus: 读取积分网络异常：${String(r.message ?? "").slice(0, 120)}`)
          return note("网络", "读取平台积分失败（网络）")
        }
        if (r.status && r.status !== 200) {
          warn(`quwork-plus: /api/user/self 返回 HTTP ${r.status}`)
          return note(`HTTP ${r.status}`, "平台 token 可能已过期，请重新登录")
        }
        warn(`quwork-plus: /api/user/self 业务失败：${String(r.message ?? "").slice(0, 80)}`)
        return note("业务失败", "平台 token 可能已过期，请重新登录")
      }
      const rendered = windowsFromSelf(r.data, now())
      if (rendered) return rendered
      warn("quwork-plus: /api/user/self 响应里没有可识别的积分字段")
      return note("响应里没有积分字段", "平台响应里没有可识别的积分字段")
    } catch (e) {
      warn(`quwork-plus: 读取积分异常：${String(e?.message ?? e).slice(0, 160)}`)
      return note("网络", "读取平台积分失败（网络）")
    }
  }
}
