// QuWork Plus 控制台：外部数据只经 DOM API / textContent 写入页面。
import { encodeCsv } from "./csv.mjs";
import { platformTokenState } from "./account-status.mjs";

const BASE = new URL("./", import.meta.url);
const DEFAULT_INVITE = "440597";
const ORDER_HINT = "订单号按正整数 int64 原样提交，不经浮点转换；不接受兑换码字符串。";
const PAGE_COPY = {
  accounts: ["账号", "管理本机保存的 QuWork Plus 账号：搜索、选择后刷新额度、绑定微信或导入账号。"],
  invite: ["邀请", "查看邀请摘要、手动绑定邀请码，并按所选账号拉取邀请记录。"],
  benefit: ["权益", "查询签到状态、签到、月月送与数字订单兑换，只作用于所选账号。"],
  settings: ["设置", "查看工作台端口，调整批量刷新参数。"],
};
const OUTCOME = { claimed: "签到成功", done: "今日已签到", ineligible: "不满足签到条件", inactive: "账号未激活或未绑定", captcha: "触发验证码校验", failed: "签到失败" };
const REC_KNOWN = ["created_at", "createdAt", "phone", "invitee_phone", "status", "activated", "points", "reward_points"];
const $ = (id) => document.getElementById(id);
const S = {
  accounts: [], cache: {}, settings: null, portManaged: false, meta: {}, selected: new Set(), query: "", sort: "default", detailKey: "",
  wx: { key: "", url: "" }, busy: false, records: { taskId: "", running: false, done: 0, total: 0, slots: [], page: 1, ctrl: null },
};

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) node.append(kid.nodeType ? kid : String(kid));
  return node;
}
const td = (content, cls) => el("td", cls ? { class: cls } : {}, content);
const span = (cls, text) => el("span", { class: cls }, text);
const emptyRow = (cols, text) => el("tr", {}, el("td", { colspan: cols, class: "empty" }, text));
const pick = (o, ...ks) => { for (const k of ks) if (o?.[k] != null) return o[k]; return undefined; };
const num = (v) => { if (v == null || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const orDash = (v) => (v == null || v === "" ? "—" : String(v));
const shortKey = (key) => { const s = String(key ?? ""); return s.length > 18 ? s.slice(0, 18) + "…" : s; };
const acctTitle = (a) => a.accountId || a.phone || shortKey(a.key);
const acctSub = (a) => [a.accountId && a.phone ? a.phone : "", "Key " + shortKey(a.key)].filter(Boolean).join(" · ");
const creditTotal = (c) => num(c?.credits?.total_points);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 任意外部值的单行文本化（只经 textContent 输出）。
function textOf(v, depth = 0) {
  if (v == null) return "—";
  if (typeof v !== "object") return typeof v === "boolean" ? (v ? "是" : "否") : String(v);
  if (depth >= 2) return JSON.stringify(v).slice(0, 160);
  if (Array.isArray(v)) return v.length ? v.map((x, i) => `#${i + 1} ${textOf(x, depth + 1)}`).join("；") : "（空列表）";
  const es = Object.entries(v);
  return es.length ? es.map(([k, x]) => `${k}: ${textOf(x, depth + 1)}`).join(" · ").slice(0, 400) : "（空）";
}

function expireMs(v) {
  if (v == null || v === "" || v === 0 || v === "0") return null;
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}
function fmtTime(v) {
  const ms = expireMs(v), d = new Date(ms ?? NaN), p = (n) => String(n).padStart(2, "0");
  if (ms == null || Number.isNaN(ms)) return v == null || v === "" || typeof v === "number" ? "—" : String(v);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const isOrderId = (s) => /^[1-9][0-9]{0,18}$/.test(s) && (s.length < 19 || s <= "9223372036854775807");
function safeHttpUrl(raw) { try { const u = new URL(String(raw)); return /^https?:$/.test(u.protocol) ? u.href : ""; } catch { return ""; } }

async function api(path, { method = "GET", body, signal } = {}) {
  const init = { method, signal, credentials: "same-origin", headers: { Accept: "application/json" } };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(new URL(path, BASE), init); }
  catch (e) { if (e?.name === "AbortError") throw e; throw new Error(`无法连接本机面板服务（${e?.message || "网络错误"}）`); }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.ok === false) throw new Error(String(data?.message || data?.error || `服务返回 HTTP ${res.status}`));
  return data;
}

function notify(title, items, tone = "ok") {
  const box = $("log");
  box.className = `log ${tone}`;
  box.hidden = false;
  box.replaceChildren(el("h2", {}, title), el("ul", {}, items.map((it) => el("li", { class: it.bad ? "bad" : "" }, it.bad ? "失败：" : "", it.text))));
}

function describe(action, data) {
  if (data == null) return "无返回数据";
  if (typeof data !== "object") return String(data);
  if (typeof data.outcome === "string") {
    const base = OUTCOME[data.outcome] || data.outcome;
    const extra = [data.credit != null && `+${data.credit} 积分`, data.streak != null && `连续 ${data.streak} 天`].filter(Boolean).join("，");
    return (extra ? `${base}（${extra}）` : base) + (data.message && data.message !== base ? `：${data.message}` : "");
  }
  if (action === "credits") { const total = pick(data, "total_points"); return total != null ? `额度 ${total} 积分` : "响应中没有 total_points，余额未知"; }
  if (action === "invite") { const code = pick(data, "invite_code", "inviteCode"), cnt = pick(data, "invited_count", "invitedCount"); return code ? `邀请码 ${code}${cnt != null ? `，已邀请 ${cnt} 人` : ""}` : textOf(data); }
  if (action === "reward") return pick(data, "can_claim", "canClaim") === true ? "今日可签到" : pick(data, "claimed") === true ? "今日已签到" : "签到状态已更新";
  if (action === "gifts") { const list = pick(data, "list"); return Array.isArray(list) ? `月月送 ${list.length} 项` : "月月送已更新"; }
  if (action === "models") { const count = pick(data, "count"); return data.message || (count != null ? `模型目录 ${count} 个` : "模型目录已刷新"); }
  return data.message ? String(data.message) : textOf(data);
}

function filteredAccounts() {
  const q = S.query.trim().toLowerCase();
  const list = S.accounts.filter((a) => !q || [a.accountId, a.phone, a.key].some((v) => String(v ?? "").toLowerCase().includes(q)));
  const by = {
    account: (a, b) => acctTitle(a).localeCompare(acctTitle(b), "zh-CN"),
    expire: (a, b) => (expireMs(a.expire) ?? Infinity) - (expireMs(b.expire) ?? Infinity),
    balance: (a, b) => (creditTotal(S.cache[b.key]) ?? -Infinity) - (creditTotal(S.cache[a.key]) ?? -Infinity),
  }[S.sort];
  return by ? [...list].sort(by) : list;
}

function accountCells(a) {
  const c = S.cache[a.key] || {}, total = creditTotal(c);
  const sub = [c.credits?.permanent_points != null && `永久 ${c.credits.permanent_points}`, c.credits?.limited_points != null && `受限 ${c.credits.limited_points}`].filter(Boolean).join(" · ");
  const kinds = [["credits", "额度"], ["invite", "邀请"], ["reward", "签到"], ["gifts", "月月送"]].filter(([k]) => c[k] != null).map(([, label]) => span("chip", label));
  const tokenState = platformTokenState(a);
  const cb = el("input", { type: "checkbox", "data-pick": a.key, "aria-label": `选择账号 ${acctTitle(a)}` }), on = S.detailKey === a.key;
  cb.checked = S.selected.has(a.key);
  return [
    el("td", { class: "col-check" }, el("label", { class: "hit" }, cb)),
    el("td", { class: "acct" }, span("strong", acctTitle(a)), el("span", { class: "sub", title: a.key }, acctSub(a))),
    td(span(`badge ${tokenState.tone}`, tokenState.label)),
    td([total != null ? span("strong", String(c.credits.total_points ?? total)) : span("muted", "未知"), sub && el("span", { class: "sub" }, sub)], "num"),
    td(kinds.length ? el("span", { class: "chips" }, kinds) : span("muted", "未缓存")),
    td(c.at ? fmtTime(c.at) : "—", "num"),
    td(fmtTime(a.expire), "num"),
    td(el("button", { type: "button", class: "btn", "data-act": "detail", "data-key": a.key, "aria-pressed": String(on) }, on ? "已展开" : "详情")),
  ];
}
const whoTd = (a) => td(span("strong", acctTitle(a)));
const cacheTimeTd = (c, d) => td(d != null && c.at ? fmtTime(c.at) : "—", "num");
function inviteCells(a) {
  const c = S.cache[a.key] || {}, d = c.invite;
  return [
    whoTd(a),
    td(d ? orDash(pick(d, "invite_code", "inviteCode")) : span("muted", "未拉取"), "num"),
    td(d ? orDash(pick(d, "invited_count", "invitedCount")) : "—", "num"),
    td(d ? orDash(pick(d, "points")) : "—", "num"),
    cacheTimeTd(c, d),
  ];
}
function rewardCells(a) {
  const c = S.cache[a.key] || {}, d = c.reward;
  const st = !d ? span("muted", "未拉取")
    : pick(d, "can_claim", "canClaim") === true ? span("badge ok", "今日可签到")
    : pick(d, "claimed") === true ? span("badge off", "今日已签到")
    : pick(d, "wechat_required", "wechatRequired") === true ? span("badge warn", "需先绑定微信")
    : span("badge warn", "暂不可签到");
  return [
    whoTd(a), td(st),
    td(d ? orDash(pick(d, "consecutive_days", "consecutiveDays")) : "—", "num"),
    td(d ? orDash(pick(d, "points")) : "—", "num"),
    cacheTimeTd(c, d),
  ];
}
function giftCells(a) {
  const c = S.cache[a.key] || {}, d = c.gifts;
  return [whoTd(a), td(d != null ? textOf(d) : span("muted", "未拉取")), cacheTimeTd(c, d)];
}
const TABLES = {
  accounts: { body: "acct-body", cols: 8, filter: true, empty: "还没有账号。可通过宿主登录，或点击「导入 JSON」导入已有账号。", none: "没有匹配搜索条件的账号。", cells: accountCells },
  invite: { body: "invite-body", cols: 5, cells: inviteCells },
  reward: { body: "reward-body", cols: 5, cells: rewardCells },
  gifts: { body: "gifts-body", cols: 3, cells: giftCells },
};
function renderTable(key) {
  const spec = TABLES[key], body = $(spec.body);
  body.replaceChildren();
  if (!S.accounts.length) return body.append(emptyRow(spec.cols, spec.empty || "暂无账号。"));
  const list = spec.filter ? filteredAccounts() : S.accounts;
  if (!list.length) return body.append(emptyRow(spec.cols, spec.none || "没有匹配的账号。"));
  body.append(...list.map((a) => el("tr", { class: key === "accounts" && S.selected.has(a.key) ? "is-picked" : "" }, ...spec.cells(a))));
}

function renderPickers() {
  for (const id of ["invite-pick", "benefit-pick"]) {
    const box = $(id);
    box.replaceChildren();
    if (!S.accounts.length) { box.append(el("p", { class: "hint" }, "暂无账号。")); continue; }
    for (const a of S.accounts) {
      const cb = el("input", { type: "checkbox", "data-pick": a.key });
      cb.checked = S.selected.has(a.key);
      box.append(el("label", { class: "pick" }, cb, el("span", {}, acctTitle(a) + (a.accountId && a.phone ? ` · ${a.phone}` : ""))));
    }
  }
}

function syncSelection() {
  const keys = new Set(S.accounts.map((a) => a.key));
  S.selected = new Set([...S.selected].filter((k) => keys.has(k)));
  const list = filteredAccounts(), visible = list.map((a) => a.key), on = visible.filter((k) => S.selected.has(k)).length, all = $("pick-all");
  all.disabled = !visible.length;
  all.checked = visible.length > 0 && on === visible.length;
  all.indeterminate = on > 0 && on < visible.length;
  for (const cb of document.querySelectorAll("input[data-pick]")) cb.checked = S.selected.has(cb.dataset.pick);
  for (const cb of $("acct-body").querySelectorAll("input[data-pick]")) cb.closest("tr").classList.toggle("is-picked", S.selected.has(cb.dataset.pick));
  let cents = 0, known = 0;
  for (const a of S.accounts) { const n = creditTotal(S.cache[a.key]); if (n != null) { cents += Math.round(n * 100); known += 1; } }
  $("acct-summary").textContent = S.accounts.length ? `共 ${S.accounts.length} 个账号，当前显示 ${list.length} 个，已选 ${S.selected.size} 个。已知余额合计 ${(cents / 100).toFixed(2)} 积分（${known} 个已获取；${S.accounts.length - known} 个未知，不计入合计）。` : "共 0 个账号。";
  for (const id of ["invite-pick-summary", "benefit-pick-summary"]) $(id).textContent = `选择账号（已选 ${S.selected.size} / 共 ${S.accounts.length}）`;
  updateControls();
}

function renderDetail() {
  const a = S.accounts.find((x) => x.key === S.detailKey);
  const panel = $("detail");
  panel.hidden = !a;
  panel.parentElement.classList.toggle("has-detail", !!a);
  if (!a) return;
  const c = S.cache[a.key] || {};
  const rows = [
    ["账号", acctTitle(a)], ["Key", a.key], ["账号 ID", a.accountId || "—"], ["手机号", a.phone || "—"],
    ["平台令牌状态", platformTokenState(a).label], ["到期时间", fmtTime(a.expire)],
    ["额度缓存", c.credits != null ? `${orDash(c.credits.total_points)} 积分` : "未获取"], ["缓存时间", c.at ? fmtTime(c.at) : "—"],
  ];
  $("detail-kv").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, String(v))]));
  const active = S.wx.key === a.key && S.wx.url, link = $("wx-link");
  $("wx-link-wrap").hidden = !active;
  if (active) link.href = S.wx.url; else link.removeAttribute("href");
}

const resultLabel = (key) => (!key ? "服务" : S.accounts.find((x) => x.key === key)?.accountId || shortKey(key));
const expandHistory = () => S.records.slots.flatMap((r) => {
  const who = resultLabel(r.key);
  if (!r.ok) return [{ who, error: r.message || "读取失败" }];
  const list = Array.isArray(r.data) ? r.data : r.data == null ? [] : [r.data];
  return list.length ? list.map((rec) => ({ who, rec })) : [{ who, note: "无记录" }];
});
function historyRow({ who, rec, error, note }) {
  if (!rec) return el("tr", {}, td(span("strong", who)), el("td", { colspan: 5 }, error ? [span("badge err", "失败"), " " + error] : span("muted", note)));
  const r = typeof rec === "object" && !Array.isArray(rec) ? rec : { value: rec };
  const rest = Object.fromEntries(Object.entries(r).filter(([k]) => !REC_KNOWN.includes(k))), status = pick(r, "status");
  return el("tr", {}, td(span("strong", who)), td(fmtTime(pick(r, "created_at", "createdAt")), "num"), td(orDash(pick(r, "phone", "invitee_phone"))),
    td(status ?? (pick(r, "activated") === true ? "已激活" : "—")), td(orDash(pick(r, "points", "reward_points")), "num"), td(Object.keys(rest).length ? textOf(rest, 1) : "—", "muted"));
}
function renderHistory() {
  const R = S.records, rows = expandHistory(), per = 10, pages = Math.max(1, Math.ceil(rows.length / per));
  R.page = Math.min(Math.max(1, R.page), pages);
  const status = $("history-status"), slice = rows.slice((R.page - 1) * per, R.page * per);
  status.className = "hint";
  status.textContent = !R.taskId ? "尚未拉取。点击按钮按所选账号读取邀请记录。" : `任务 ${R.taskId} ${R.running ? "进行中" : "已结束"}：已完成 ${R.done} / ${R.total || "?"}`;
  $("history-body").replaceChildren(...(slice.length ? slice.map(historyRow) : [emptyRow(6, R.running ? "正在拉取，结果到达后会显示在此处。" : "暂无邀请记录。选择账号后点击「拉取邀请记录」。")]));
  $("history-page").textContent = rows.length ? `第 ${R.page} / ${pages} 页，共 ${rows.length} 条` : "第 0 / 0 页";
  $("history-prev").disabled = R.page <= 1;
  $("history-next").disabled = R.page >= pages;
}
function historyCsv() {
  const rows = [["账号", "时间", "被邀请人", "状态", "积分"]];
  for (const result of S.records.slots) {
    if (!result) continue;
    const who = resultLabel(result.key);
    if (!result.ok) { rows.push([who, "", "", `读取失败：${result.message || "读取失败"}`, ""]); continue; }
    const records = Array.isArray(result.data) ? result.data : result.data == null ? [] : [result.data];
    if (!records.length) { rows.push([who, "", "", "无记录", ""]); continue; }
    for (const item of records) {
      const record = item && typeof item === "object" && !Array.isArray(item) ? item : { value: item };
      const status = pick(record, "status") ?? (pick(record, "activated") === true ? "已激活" : "—");
      rows.push([who, fmtTime(pick(record, "created_at", "createdAt")), pick(record, "phone", "invitee_phone") ?? "—", status,
        pick(record, "points", "reward_points") ?? "—"]);
    }
  }
  return encodeCsv(rows);
}
function downloadHistoryCsv() {
  const blob = new Blob([historyCsv()], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob), link = el("a", { href: url, download: `quwork-plus-invites-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  notify("邀请记录已导出", [{ text: "CSV 包含当前任务已加载的记录和逐账号错误，没有额外请求平台。" }]);
}
async function pollHistory(task) {
  const { taskId, ctrl } = task, path = `api/tasks/${encodeURIComponent(taskId)}`;
  const alive = () => S.records === task && !ctrl.signal.aborted;
  try {
    while (alive() && task.running) {
      await pause(700);
      if (!alive() || !task.running) return;
      const { running, done, total, updates } = await api(`${path}?since=${task.done}`, { signal: ctrl.signal });
      if (!alive()) return;
      if (running === task.running && done === task.done && total === task.total) continue;
      for (const { index, result } of updates) task.slots[index] = result;
      Object.assign(task, { running, done, total });
      renderHistory(); updateControls();
    }
  } catch (e) {
    if (e?.name === "AbortError" || !alive()) return;
    task.running = false; renderHistory(); updateControls();
    notify("邀请记录轮询中断", [{ bad: true, text: e?.message || String(e) }], "err");
  }
}

function fillSettingsForm() {
  const s = S.settings || {};
  const port = $("set-port");
  port.value = s.port ?? 4492;
  port.readOnly = S.portManaged;
  $("port-hint").textContent = S.portManaged
    ? "端口由 Magpie 管理。要更改端口，请修改 QuWork Plus 的插件选项并重新加载插件。"
    : "仅监听 127.0.0.1。端口在重启后生效；若被占用，会依次尝试后续两个端口。";
  $("set-concurrency").value = s.concurrency ?? 2;
  $("set-historyPages").value = s.historyPages ?? 3;
  $("set-autoRefresh").checked = s.autoRefresh === true;
}
function renderMeta() {
  const rows = [["模型服务地址", S.meta.modelBaseUrl], ["平台服务地址", S.meta.platformBaseUrl], ["设置文件", S.meta.settingsPath]];
  $("meta-kv").replaceChildren(...rows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, String(v || "—"))]));
}
function renderAll() {
  renderPickers();
  for (const key of Object.keys(TABLES)) renderTable(key);
  renderDetail();
  renderHistory();
  renderMeta();
  syncSelection();
}

function updateControls() {
  const sel = S.selected.size > 0, code = $("bind-code").value.trim(), order = $("order-id").value.trim(), badOrder = order.length > 0 && !isOrderId(order);
  const off = {
    "btn-refresh-selected": !sel, "btn-refresh-all": false, "btn-models": false, "btn-settings-save": false,
    "btn-import-run": !$("import-text").value.trim(), "btn-delete": !sel, "btn-delete-confirm": !sel,
    "btn-copy-code": !code, "btn-invite-bind": !sel || !code, "btn-invite-refresh": !sel, "btn-invite-history": !sel || S.records.running,
    "btn-history-export": !S.records.taskId || S.records.running, "btn-history-abort": !S.records.running, "btn-reward": !sel, "btn-claim": !sel, "btn-gifts": !sel, "btn-redeem": !sel || !isOrderId(order),
    "btn-wechat-start": !S.detailKey, "btn-wechat-finish": !S.detailKey || !$("wx-callback").value.trim(),
  };
  for (const [id, v] of Object.entries(off)) { const b = $(id); if (b) b.disabled = v || S.busy; }
  $("order-id").setAttribute("aria-invalid", String(badOrder));
  const hint = $("order-hint");
  hint.classList.toggle("bad", badOrder);
  hint.textContent = badOrder ? "订单号无效：请输入纯数字正整数，不超过 int64 上限 9223372036854775807。" : ORDER_HINT;
  const confirm = $("delete-confirm");
  if (!sel) confirm.hidden = true;
  else if (!confirm.hidden) $("delete-text").textContent = `将删除所选的 ${S.selected.size} 个账号的本机记录（仅 QuWork Plus 账号），平台侧账号不受影响。`;
  $("busy").textContent = S.busy ? "正在处理请求…" : "";
}

function showPage(name, focus) {
  if (!PAGE_COPY[name]) return;
  for (const b of document.querySelectorAll(".nav-item")) b.dataset.page === name ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current");
  for (const sec of document.querySelectorAll(".page")) sec.hidden = sec.id !== `page-${name}`;
  $("page-title").textContent = PAGE_COPY[name][0];
  $("page-lead").textContent = PAGE_COPY[name][1];
  document.title = `${PAGE_COPY[name][0]} · QuWork Plus 控制台`;
  if (focus) { $("main").focus({ preventScroll: true }); window.scrollTo({ top: 0 }); }
}

function applyState(st) {
  S.accounts = Array.isArray(st?.accounts) ? st.accounts : [];
  S.cache = st && typeof st.cache === "object" && st.cache ? st.cache : {};
  if (st?.settings) S.settings = { ...(S.settings || {}), ...st.settings };
  S.meta = { modelBaseUrl: st?.modelBaseUrl || "", platformBaseUrl: st?.platformBaseUrl || "", settingsPath: st?.settingsPath || S.meta.settingsPath || "" };
  const keys = new Set(S.accounts.map((a) => a.key));
  S.selected = new Set([...S.selected].filter((k) => keys.has(k)));
  if (S.detailKey && !keys.has(S.detailKey)) S.detailKey = "";
}
function applySettings(res) {
  if (res?.settings) S.settings = { ...(S.settings || {}), ...res.settings };
  S.portManaged = res?.portManaged === true;
  if (res?.settingsPath) S.meta.settingsPath = res.settingsPath;
  fillSettingsForm();
}
const refreshState = async () => applyState(await api("api/state"));

async function runAction(fn) {
  if (S.busy) return;
  S.busy = true;
  updateControls();
  try { await fn(); }
  catch (e) { notify("操作未完成", [{ bad: true, text: e?.message || String(e) }], "err"); }
  finally { S.busy = false; updateControls(); }
}
function executeAndReport(title, action, params = {}, all = false) {
  return runAction(async () => {
    const keys = [...S.selected], body = { action, ...params };
    if (!all && !keys.length) throw new Error("请先选择至少一个账号。");
    if (!all) body.keys = keys;
    const d = await api("api/execute", { method: "POST", body });
    const results = Array.isArray(d.results) ? d.results : [];
    await refreshState();
    renderAll();
    const lines = results.map((r) => ({ bad: !r.ok, text: `${resultLabel(r.key)}：${r.ok ? describe(action, r.data) : r.message || "失败"}` }));
    const bad = results.filter((r) => !r.ok).length;
    notify(`${title}：共 ${results.length} 项${bad ? `，${bad} 项失败` : "，全部成功"}`, lines.length ? lines : [{ text: "服务未返回逐项结果。" }], bad ? "warn" : "ok");
  });
}

function saveSettings() {
  return runAction(async () => {
    const body = { concurrency: Number($("set-concurrency").value), historyPages: Number($("set-historyPages").value), autoRefresh: $("set-autoRefresh").checked };
    const errs = [];
    if (!S.portManaged) {
      body.port = Number($("set-port").value);
      if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) errs.push("端口必须是 1–65535 的整数。");
    }
    if (!Number.isInteger(body.concurrency) || body.concurrency < 1) errs.push("并发数必须是正整数。");
    if (!Number.isInteger(body.historyPages) || body.historyPages < 1) errs.push("历史页数必须是正整数。");
    const status = $("settings-status");
    if (errs.length) { status.classList.add("bad"); status.textContent = "未保存：" + errs.join(" "); return notify("设置未保存", errs.map((text) => ({ bad: true, text })), "err"); }
    const d = await api("api/settings", { method: "POST", body });
    applySettings(d);
    renderMeta();
    status.classList.remove("bad"); status.textContent = "已保存";
    const s = S.settings;
    notify("设置已保存", [{ text: `端口 ${s.port} · 并发 ${s.concurrency} · 历史每账号 ${s.historyPages} 页 · 自动刷新${s.autoRefresh ? "开启" : "关闭"}` }], "ok");
  });
}

// 直接映射到 execute 的按钮：[标题, action, 额外参数, 是否全部账号]。
const SIMPLE = {
  refreshSelected: ["刷新所选额度", "credits"],
  refreshAll: ["全量刷新额度", "credits", {}, true],
  models: ["刷新模型目录", "models", {}, true],
  inviteRefresh: ["刷新邀请摘要", "invite"],
  rewardRefresh: ["刷新签到状态", "reward"],
  claim: ["每日签到", "claim"],
  gifts: ["刷新月月送", "gifts"],
};
const paintAccounts = () => { renderTable("accounts"); syncSelection(); renderDetail(); };

const ACTIONS = {
  nav: (b) => showPage(b.dataset.page, true),
  toggleImport: () => {
    const panel = $("import-panel");
    panel.hidden = !panel.hidden;
    $("btn-import-toggle").setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) $("import-text").focus();
  },
  importRun: () => runAction(async () => {
    const text = $("import-text").value.trim();
    if (!text) throw new Error("请粘贴要导入的账号文本。");
    const d = await api("api/accounts/import", { method: "POST", body: { text } });
    await refreshState(); $("import-text").value = ""; renderAll();
    const errs = Array.isArray(d.errors) ? d.errors.map((e) => textOf(e)) : [], imported = d.imported ?? 0;
    notify(`导入完成：成功 ${imported} 个，失败 ${errs.length} 条`, [{ text: `成功导入 ${imported} 个账号` }, ...errs.map((text) => ({ bad: true, text }))], errs.length ? "warn" : "ok");
  }),
  askDelete: () => {
    if (!S.selected.size) return;
    $("delete-confirm").hidden = false;
    updateControls();
    $("btn-delete-confirm").focus();
  },
  cancelDelete: () => { $("delete-confirm").hidden = true; $("btn-delete").focus(); },
  confirmDelete: () => runAction(async () => {
    const keys = [...S.selected];
    if (!keys.length) throw new Error("没有选中任何账号。");
    const d = await api("api/accounts/delete", { method: "POST", body: { keys } });
    S.selected.clear();
    if (keys.includes(S.detailKey)) S.detailKey = "";
    $("delete-confirm").hidden = true;
    await refreshState(); renderAll();
    notify("删除账号完成", [{ text: `已移除 ${d.removed ?? keys.length} 个本机账号记录` }], "ok");
  }),
  detail: (b) => {
    const key = b.dataset.key;
    if (S.detailKey !== key) { S.detailKey = key; S.wx = { key: "", url: "" }; $("wx-callback").value = ""; }
    paintAccounts();
  },
  closeDetail: () => { S.detailKey = ""; S.wx = { key: "", url: "" }; paintAccounts(); },
  wechatStart: () => runAction(async () => {
    const key = S.detailKey;
    if (!key) throw new Error("请先打开一个账号的详情。");
    const url = safeHttpUrl((await api("api/wechat/start", { method: "POST", body: { key } })).url);
    if (!url) throw new Error("服务返回的二维码链接不是 http(s) 地址。");
    S.wx = { key, url }; renderDetail();
    try { window.open(url, "_blank", "noopener,noreferrer"); } catch { /* 被拦截时使用详情里的链接 */ }
    notify("微信绑定已开始", [{ text: "已请求官方二维码链接；若未自动打开，请点击详情里的「在新窗口打开二维码页面」。扫码后把浏览器地址栏的完整回调地址粘贴回详情，再点「完成绑定」。" }], "ok");
  }),
  wechatFinish: () => runAction(async () => {
    const key = S.detailKey, callbackUrl = $("wx-callback").value.trim();
    if (!key || !callbackUrl) throw new Error("请先打开账号详情并粘贴回调地址。");
    const d = await api("api/wechat/finish", { method: "POST", body: { key, callbackUrl } });
    $("wx-callback").value = ""; S.wx = { key: "", url: "" }; renderDetail();
    notify("微信绑定", [{ text: String(d.message || "绑定完成") }], "ok");
  }),
  copyCode: () => runAction(async () => {
    const code = $("bind-code").value.trim();
    if (!code) throw new Error("邀请码为空，无法复制。");
    $("copy-status").textContent = "";
    try { await navigator.clipboard.writeText(code); }
    catch { $("bind-code").focus(); $("bind-code").select(); throw new Error("剪贴板不可用，已选中输入框内容，请按 Ctrl+C 手动复制。"); }
    $("copy-status").textContent = `已复制邀请码 ${code}`;
    notify("邀请码已复制", [{ text: `已复制 ${code} 到剪贴板` }], "ok");
  }),
  inviteBind: () => {
    const code = $("bind-code").value.trim() || DEFAULT_INVITE;
    return executeAndReport(`绑定邀请码 ${code}`, "bind", { code });
  },
  historyStart: () => runAction(async () => {
    const keys = [...S.selected];
    if (!keys.length) throw new Error("请先选择至少一个账号。");
    S.records.ctrl?.abort();
    const d = await api("api/history", { method: "POST", body: { keys, pages: S.settings?.historyPages ?? 3 } });
    S.records = { taskId: d.taskId, running: true, done: 0, total: 0, slots: [], page: 1, ctrl: new AbortController() };
    renderHistory(); updateControls();
    pollHistory(S.records);
  }),
  historyAbort: () => {
    if (!S.records.running) return;
    S.records.ctrl?.abort(); S.records.running = false; renderHistory(); updateControls();
    notify("已中止邀请记录轮询", [{ text: "已停止轮询；服务端任务可能仍在后台运行，稍后可重新拉取。" }], "warn");
  },
  historyExport: () => downloadHistoryCsv(),
  historyPage: (b) => { S.records.page += Number(b.dataset.step); renderHistory(); },
  redeem: () => {
    const orderId = $("order-id").value.trim();
    if (!isOrderId(orderId)) { updateControls(); notify("订单号无效", [{ bad: true, text: "订单号必须是纯数字正整数，不超过 int64 上限 9223372036854775807，不接受字母或兑换码。" }], "err"); return; }
    return executeAndReport(`数字订单兑换 ${orderId}`, "redeem", { orderId });
  },
};

function bindEvents() {
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b || b.disabled) return;
    const act = b.dataset.act;
    if (SIMPLE[act]) executeAndReport(...SIMPLE[act]);
    else ACTIONS[act]?.(b, e);
  });
  document.addEventListener("change", (e) => {
    const t = e.target;
    if (t.id === "pick-all") {
      for (const a of filteredAccounts()) t.checked ? S.selected.add(a.key) : S.selected.delete(a.key);
      syncSelection();
    } else if (t.matches?.("input[data-pick]")) {
      t.checked ? S.selected.add(t.dataset.pick) : S.selected.delete(t.dataset.pick);
      syncSelection();
    } else if (t.id === "acct-sort") {
      S.sort = t.value; renderTable("accounts"); syncSelection();
    }
  });
  document.addEventListener("input", (e) => {
    const t = e.target;
    if (t.id === "acct-search") { S.query = t.value; renderTable("accounts"); syncSelection(); return; }
    if (t.id === "bind-code") $("copy-status").textContent = "";
    updateControls();
  });
  $("settings-form").addEventListener("submit", (e) => { e.preventDefault(); saveSettings(); });
}

async function init() {
  bindEvents();
  showPage("accounts", false);
  renderHistory();
  updateControls();
  try {
    const [state, settingsRes] = await Promise.all([api("api/state"), api("api/settings")]);
    applyState(state);
    applySettings(settingsRes);
    $("bind-code").value = state.inviteCode || DEFAULT_INVITE;
    renderAll();
    if (S.settings?.autoRefresh === true) await executeAndReport("自动刷新额度（设置已开启）", "credits", {}, true);
  } catch (e) {
    notify("加载初始数据失败", [{ bad: true, text: `${e?.message || e}。请确认本机面板服务正在运行，然后刷新页面重试。` }], "err");
    updateControls();
  }
}

init();
