// 入口导航：只读宿主桥接（window.magpie）的端口与服务路径，不做网络探测或 fetch 试探。
(() => {
  const DEFAULT_PORT = 4492, WAIT_MS = 1500, OPTIONS_MS = 1200;
  const $ = (id) => document.getElementById(id);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const limited = (value, ms) => Promise.race([Promise.resolve(value), pause(ms)]);
  const say = (text, bad) => { const n = $("entry-status"); if (n) { n.textContent = text; n.classList.toggle("bad", !!bad); } };
  const step = (state) => { const n = $("entry-step"); if (n) n.dataset.state = state; };

  async function readBridge() {
    const start = Date.now();
    while (!window.magpie && Date.now() - start < WAIT_MS) await pause(60);
    return window.magpie || null;
  }
  function portOf(options) {
    const value = options?.port;
    const n = typeof value === "string" ? Number(/^\p{White_Space}*([+-]?[0-9]+)\p{White_Space}*$/u.exec(value)?.[1]) : value;
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
  }
  function serviceOf(service) {
    if (typeof service !== "string" || !service) return "";
    try { const u = new URL(service, location.href); return /^https?:$/.test(u.protocol) ? u.href : ""; } catch { return ""; }
  }

  async function run() {
    step("wait");
    const bridge = await readBridge();
    let port = DEFAULT_PORT, service = "", note = "未检测到宿主桥接，正在打开本机面板";
    if (bridge) {
      try { service = serviceOf(bridge.service); } catch { service = ""; }
      if (!service) {
        try { port = portOf(await limited(bridge.options?.get?.(), OPTIONS_MS)); } catch { port = DEFAULT_PORT; }
      }
      note = service ? "正在通过宿主转发进入面板" : `正在打开本机面板（端口 ${port}）`;
    }
    const target = service || `http://127.0.0.1:${port}/`, link = $("entry-manual"), meta = $("entry-refresh");
    if (link) link.href = target;
    if (meta) meta.setAttribute("content", `5;url=${target}`);
    step(service ? "service" : "local");
    say(note, false);
    setTimeout(() => {
      try { location.replace(target); } catch { step("fail"); say("自动跳转失败，请点击下方手动链接。", true); }
    }, 400);
  }

  run().catch((e) => { step("fail"); say(`读取宿主桥接失败：${e?.message || e}。请点击下方手动链接。`, true); });
})();
