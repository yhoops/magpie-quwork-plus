function expiryMs(value) {
  if (value == null || value === "" || value === 0 || value === "0") return null;
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function platformTokenState(account, now = Date.now()) {
  if (!account.hasPlatformToken) return { label: "未配置平台 token", tone: "off" };
  const expiry = expiryMs(account.expire);
  if (expiry == null) return { label: "到期时间未知", tone: "off" };
  if (expiry <= now) return { label: "已过期", tone: "err" };
  if (expiry <= now + 7 * 24 * 60 * 60 * 1000) return { label: "7 天内到期", tone: "warn" };
  return { label: "未过期，状态未验证", tone: "ok" };
}
