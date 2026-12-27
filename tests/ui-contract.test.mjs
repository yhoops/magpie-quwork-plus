import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const read = (name) => readFileSync(new URL(`../console/${name}`, import.meta.url), "utf8");
const html = read("workspace.html");
const js = read("workspace.js");
const css = read("workspace.css");
const entry = read("entry.html");
const bridge = read("bridge.js");

test("workspace 引用的 DOM id 与 data-act 全部存在", () => {
  const ids = new Set([...js.matchAll(/\$\("([a-z0-9-]+)"\)/gi)].map((m) => m[1]));
  for (const id of ["invite-pick", "benefit-pick", ...ids]) assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  for (const body of ["acct-body", "invite-body", "reward-body", "gifts-body"]) assert.ok(html.includes(`id="${body}"`), `missing #${body}`);
  assert.match(html, /id="btn-history-export"[^>]*data-act="historyExport"/);
  const acts = new Set([...html.matchAll(/data-act="([a-zA-Z]+)"/g)].map((m) => m[1]));
  for (const act of acts) assert.match(js, new RegExp(`\\b${act}:`), `missing action ${act}`);
});

test("外部数据不经 HTML 注入点渲染", () => {
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  assert.match(js, /textContent/);
  assert.match(js, /document\.createElement/);
});

test("初始只读 state/settings，动作均由用户触发，无定时器", () => {
  assert.match(js, /Promise\.all\(\[api\("api\/state"\), api\("api\/settings"\)\]\)/);
  assert.doesNotMatch(js, /setInterval/);
  assert.match(js, /S\.settings\?\.autoRefresh === true/);
  assert.match(js, /new URL\("\.\/", import\.meta\.url\)/);
  assert.match(js, /new URL\(path, BASE\)/);
});

test("不选择账号就不会触发账号动作；全量仅限显式按钮", () => {
  assert.match(js, /if \(!all && !keys\.length\) throw new Error\("请先选择至少一个账号。"\)/);
  assert.match(js, /refreshAll: \["全量刷新额度", "credits", \{\}, true\]/);
  assert.match(js, /models: \["刷新模型目录", "models", \{\}, true\]/);
  assert.match(js, /if \(!all\) body\.keys = keys/);
});

test("邀请码默认 440597 仅手动提交，订单号按字符串提交", () => {
  assert.match(html, /id="bind-code"[^>]*value="440597"/);
  assert.match(js, /DEFAULT_INVITE = "440597"/);
  assert.doesNotMatch(js, /api\/user\/activate/);
  assert.match(js, /"bind", \{ code \}/);
  assert.match(js, /"redeem", \{ orderId \}/);
  assert.doesNotMatch(js, /Number\(orderId\)|parseInt\(orderId|parseFloat\(orderId/);
  assert.match(js, /\^\[1-9\]\[0-9\]\{0,18\}\$/);
});

test("未知余额不显示为 0，且合计只统计已知余额", () => {
  assert.match(js, /span\("muted", "未知"\)/);
  assert.match(js, /已知余额合计/);
  assert.match(js, /不计入合计/);
});

test("设计令牌、深色模式与触控尺寸", () => {
  for (const hex of ["#f5f7fc", "#ffffff", "#17233b", "#53627b", "#2956d7", "#d8e0ef"]) assert.ok(css.includes(hex), hex);
  assert.match(css, /prefers-color-scheme:\s*dark/);
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /overflow-x:\s*auto/);
  for (const family of ["Segoe UI Variable", "PingFang SC", "Microsoft YaHei"]) assert.ok(css.includes(family), family);
});

test("页面不加载远端字体、图片或脚本", () => {
  for (const [name, src] of [["workspace.html", html], ["workspace.css", css], ["entry.html", entry]]) {
    assert.doesNotMatch(src, /<(?:script|link|img)[^>]+(?:src|href)="https?:/i, name);
    assert.doesNotMatch(src, /@import|url\(\s*["']?https?:/i, name);
  }
  assert.doesNotMatch(css, /@font-face/);
  assert.doesNotMatch(bridge, /fetch\(|XMLHttpRequest/);
});

test("入口桥接读取宿主端口与服务并保留手动链接和 meta 兜底", () => {
  assert.match(entry, /<script src="_magpie\/bridge\.js"><\/script>/);
  assert.match(entry, /<script src="bridge\.js"><\/script>/);
  assert.match(entry, /<meta id="entry-refresh" http-equiv="refresh" content="6;url=http:\/\/127\.0\.0\.1:4492\/">/);
  assert.match(entry, /id="entry-manual"[^>]*href="http:\/\/127\.0\.0\.1:4492\/"/);
  assert.match(bridge, /DEFAULT_PORT = 4492/);
  assert.match(bridge, /window\.magpie/);
  assert.match(bridge, /options\?\.get\?\.\(\)/);
  assert.match(bridge, /new URL\(service, location\.href\)/);
  assert.match(bridge, /location\.replace\(target\)/);
});

async function navigate(magpie) {
  const link = {}, meta = { setAttribute(name, value) { this[name] = value; } };
  const target = await new Promise((replace) => {
    runInNewContext(bridge, {
      URL,
      window: { magpie },
      document: { getElementById: (id) => ({ "entry-manual": link, "entry-refresh": meta })[id] },
      location: { href: "http://127.0.0.1:3499/plugins/example/entry.html", replace },
      setTimeout: (callback, ms) => { if (ms === 400) queueMicrotask(callback); },
    });
  });
  assert.equal(link.href, target);
  assert.equal(meta.content, `5;url=${target}`);
  return target;
}

test("桌面入口按 Magpie 十进制端口规则跳转", { timeout: 1000 }, async () => {
  for (const [port, expected] of [[14577, 14577], [" +14578 ", 14578], ["\u008514579\u0085", 14579], [true, 4492], ["0x38f1", 4492], ["1e4", 4492], ["\ufeff14579", 4492], [0, 4492], [65536, 4492], [undefined, 4492]]) {
    assert.equal(await navigate({ options: { get: async () => ({ port }) } }), `http://127.0.0.1:${expected}/`, JSON.stringify(port));
  }
});

test("Web 入口使用宿主服务地址，无需等待桌面端口选项", { timeout: 1000 }, async () => {
  let reads = 0;
  const target = await navigate({ service: "./_magpie/service/", options: { get: async () => { reads++; return { port: 14577 }; } } });
  assert.equal(target, "http://127.0.0.1:3499/plugins/example/_magpie/service/");
  assert.equal(reads, 0);
});
