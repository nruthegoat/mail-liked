#!/usr/bin/env node
/* loli finder server v7.0 — proxy, pad v ault, venice bridge, stealth chrome bridge */
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const DATA = path.join(HERE, ".data");
const DL = path.join(DATA, "downloads");
const PADS = path.join(DATA, "pads");
const PROFILE = path.join(DATA, "chrome-profile");
const INDEX = path.join(HERE, "index.html");
const XV = ":99";
const UA = process.env.CHROME_UA ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

for (const d of [DATA, DL, PADS, PROFILE]) fs.mkdirSync(d, { recursive: true });

const json = (res, code, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" });
  res.end(b);
};
const readBody = (req, limit = 8e6) => new Promise((ok, no) => {
  let n = 0; const c = [];
  req.on("data", d => { n += d.length; if (n > limit) { no(new Error("body too large")); req.destroy(); } else c.push(d); });
  req.on("end", () => ok(Buffer.concat(c).toString("utf8")));
  req.on("error", no);
});
const parseJson = s => { try { return JSON.parse(s || "{}"); } catch { return {}; } };
const safeId = s => /^[\w-]{1,60}$/.test(String(s || ""));

/* ------------------------------------------------------------------ fetch proxy */
async function handleFetch(req, res, u) {
  const target = u.searchParams.get("url");
  if (!target) return json(res, 400, { error: "url required" });
  if (!/^https?:/i.test(target)) return json(res, 400, { error: "http(s) only" });
  const cookie = req.headers["x-mr-cookie"] || "";
  try {
    const r = await fetch(target, {
      redirect: "follow",
      signal: AbortSignal.timeout(35000),
      headers: {
        "user-agent": UA,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "ru,en-US;q=0.8,en;q=0.7",
        ...(cookie ? { cookie } : {})
      }
    });
    const body = await r.text();
    res.writeHead(r.status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" });
    res.end(body);
  } catch (e) {
    json(res, 502, { error: e.message });
  }
}

/* ------------------------------------------------------------------ pad vault */
const padPath = id => path.join(PADS, id + ".b64");
const padRev = s => crypto.createHash("sha1").update(s).digest("hex").slice(0, 12);

async function padGet(res, id) {
  if (!safeId(id)) return json(res, 400, { error: "bad id" });
  try {
    const blob = await fsp.readFile(padPath(id), "utf8");
    json(res, 200, { blob, rev: padRev(blob) });
  } catch {
    json(res, 200, { blob: null, rev: "" });
  }
}
async function padPut(req, res, id) {
  if (!safeId(id)) return json(res, 400, { error: "bad id" });
  const { blob, baseRev } = parseJson(await readBody(req));
  if (typeof blob !== "string") return json(res, 400, { error: "blob required" });
  let cur = "";
  try { cur = await fsp.readFile(padPath(id), "utf8"); } catch {}
  const rev = padRev(cur);
  if (cur && baseRev !== undefined && baseRev !== "" && baseRev !== rev) return json(res, 409, { error: "conflict", rev });
  await fsp.writeFile(padPath(id), blob);
  json(res, 200, { rev: padRev(blob) });
}
async function padList(res) {
  const out = [];
  for (const f of await fsp.readdir(PADS).catch(() => [])) {
    if (!f.endsWith(".b64")) continue;
    const st = await fsp.stat(path.join(PADS, f)).catch(() => null);
    if (st) out.push({ id: f.slice(0, -4), bytes: st.size, mtime: st.mtimeMs });
  }
  json(res, 200, { pads: out });
}

/* ------------------------------------------------------------------ venice */
const VFILE = path.join(DATA, "venice.json");
const VLIMIT = 10;
let vState = { accounts: [], lastError: null };
try { vState = { ...vState, ...JSON.parse(fs.readFileSync(VFILE, "utf8")) }; } catch {}
const vSave = () => fsp.writeFile(VFILE, JSON.stringify(vState, null, 2)).catch(() => {});
const vReady = () => vState.accounts.filter(a => !a.dead && !a.exhausted);
const vToday = () => new Date().toISOString().slice(0, 10);
for (const a of vState.accounts) {
  if (a.day !== vToday()) { a.day = vToday(); a.sentToday = 0; a.exhausted = false; }
}
const vPick = pinned => {
  if (pinned) { const p = vState.accounts.find(a => a.id === pinned); if (p && !p.dead) return p; }
  return vReady().sort((a, b) => (a.sentToday || 0) - (b.sentToday || 0))[0] || null;
};
async function vProvision(want) {
  const pool = (process.env.VENICE_KEYS || "").split(/[,\s]+/).filter(Boolean);
  const have = new Set(vState.accounts.map(a => a.key));
  let started = 0;
  for (const k of pool) {
    if (started >= want) break;
    if (have.has(k)) continue;
    vState.accounts.push({ id: crypto.randomBytes(4).toString("hex"), kind: "key", key: k, label: "key " + k.slice(0, 6), sentToday: 0, day: vToday(), limit: VLIMIT, lastUsed: null, dead: false, exhausted: false });
    started++;
  }
  if (!started && !pool.length) vState.lastError = "no VENICE_KEYS in env — provision adds nothing until you set some";
  else if (started) vState.lastError = null;
  if (started) await vSave();
  return { started, cooled: false, lastError: vState.lastError };
}

async function vChat(req, res) {
  const { model, messages, accountId } = parseJson(await readBody(req));
  if (!Array.isArray(messages) || !messages.length) return json(res, 400, { error: "messages required" });
  const acct = vPick(accountId);
  if (!acct) return json(res, 503, { error: "no venice account — add a key or set VENICE_KEYS" });
  const target = process.env.VENICE_CHAT_PATH || "https://api.venice.ai/api/v1/chat/completions";
  const payload = { model: model || "venice-uncensored-1-2", messages: messages.map(m => ({ role: m.role, content: m.content })), stream: true };
  const headers = { "content-type": "application/json", accept: "text/event-stream", "user-agent": UA };
  if (acct.kind === "wallet") headers.authorization = "Bearer " + acct.key; else headers.authorization = "Bearer " + acct.key;
  let upstream;
  try {
    upstream = await fetch(target, { method: "POST", headers, body: JSON.stringify(payload) });
  } catch (e) {
    vState.lastError = "upstream: " + e.message; await vSave();
    return json(res, 502, { error: vState.lastError });
  }
  if (!upstream.ok) {
    const t = await upstream.text().catch(() => "");
    vState.lastError = "HTTP " + upstream.status + " " + t.slice(0, 200);
    if (upstream.status === 401 || upstream.status === 429) { acct.dead = upstream.status === 401; acct.exhausted = upstream.status === 429; }
    await vSave();
    return json(res, upstream.status, { error: vState.lastError });
  }
  acct.sentToday = (acct.sentToday || 0) + 1;
  acct.day = vToday();
  acct.lastUsed = Date.now();
  if (acct.sentToday >= (acct.limit || VLIMIT)) acct.exhausted = true;
  await vSave();
  res.writeHead(200, {
    "content-type": upstream.headers.get("content-type") || "text/event-stream",
    "cache-control": "no-store",
    "x-venice-account": acct.label || acct.id,
    "x-venice-rotated": accountId && accountId !== acct.id ? "1" : "0"
  });
  if (!upstream.body) return res.end();
  const rd = upstream.body.getReader();
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    res.write(Buffer.from(value));
  }
  res.end();
}

/* ------------------------------------------------------------------ chrome bridge */
const CH = {
  proc: null, cdp: null, running: false, display: "", displayReady: false,
  tabs: [], active: null, downloads: new Map(), clients: new Set(),
  sessions: new Map(), proxy: process.env.CHROME_PROXY || ""
};

const STEALTH_JS = `(() => {
  try { Object.defineProperty(Navigator.prototype, "webdriver", { get: () => false }); } catch (e) {}
  try { window.chrome = window.chrome || {}; window.chrome.runtime = window.chrome.runtime || {}; } catch (e) {}
  try {
    Object.defineProperty(Navigator.prototype, "languages", { get: () => ["en-US", "en"] });
    Object.defineProperty(Navigator.prototype, "language", { get: () => "en-US" });
  } catch (e) {}
  try {
    const mk = (n, f) => { const o = Object.create(Plugin.prototype); Object.defineProperty(o, "name", { value: n }); Object.defineProperty(o, "filename", { value: f }); return o; };
    const list = [mk("PDF Viewer", "internal-pdf-viewer"), mk("Chrome PDF Viewer", "internal-pdf-viewer"), mk("Chromium PDF Viewer", "internal-pdf-viewer")];
    Object.defineProperty(Navigator.prototype, "plugins", { get: () => list });
    Object.defineProperty(Navigator.prototype, "mimeTypes", { get: () => [] });
  } catch (e) {}
  try {
    const q = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = p => (p && p.name === "notifications") ? Promise.resolve({ state: Notification.permission, onchange: null }) : q(p);
  } catch (e) {}
  try {
    const gp = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (p) {
      if (p === 37445) return "Intel Inc.";
      if (p === 37446) return "Intel Iris OpenGL Engine";
      return gp.call(this, p);
    };
  } catch (e) {}
})();`;

function chromeBin() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  for (const b of ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"]) {
    const r = spawnSync("which", [b], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}
const displayLive = () => fs.existsSync("/tmp/.X11-unix/X" + XV.slice(1));

async function ensureXvfb() {
  if (displayLive()) { CH.display = XV; CH.displayReady = true; return; }
  const r = spawnSync("which", ["Xvfb"], { encoding: "utf8" });
  if (r.status !== 0) { CH.display = ""; CH.displayReady = false; throw new Error("Xvfb not installed — run the apt line"); }
  spawn("Xvfb", [XV, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], { detached: true, stdio: "ignore" }).unref();
  for (let i = 0; i < 40; i++) {
    await new Promise(r2 => setTimeout(r2, 150));
    if (displayLive()) { CH.display = XV; CH.displayReady = true; return; }
  }
  throw new Error("Xvfb did not come up");
}

let WSImpl = null;
async function wsCtor() {
  if (WSImpl) return WSImpl;
  if (globalThis.WebSocket) { WSImpl = globalThis.WebSocket; return WSImpl; }
  const mod = await import("ws");
  WSImpl = mod.default || mod.WebSocket;
  return WSImpl;
}

class CDP {
  constructor(url) { this.url = url; this.n = 0; this.wait = new Map(); this.handlers = new Map(); }
  async connect() {
    const WS = await wsCtor();
    await new Promise((ok, no) => {
      this.ws = new WS(this.url);
      this.ws.addEventListener("open", ok, { once: true });
      this.ws.addEventListener("error", () => no(new Error("cdp socket failed")), { once: true });
    });
    this.ws.addEventListener("message", ev => {
      const raw = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.id && this.wait.has(m.id)) {
        const p = this.wait.get(m.id); this.wait.delete(m.id);
        m.error ? p.no(new Error(m.error.message)) : p.ok(m.result);
        return;
      }
      const hs = m.method && this.handlers.get(m.method);
      if (hs) for (const h of hs) { try { h(m.params, m.sessionId); } catch {} }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.n;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    try { this.ws.send(JSON.stringify(msg)); } catch (e) { return Promise.reject(e); }
    return new Promise((ok, no) => {
      this.wait.set(id, { ok, no });
      setTimeout(() => { if (this.wait.delete(id)) no(new Error(method + " timed out")); }, 25000);
    });
  }
  on(m, fn) { if (!this.handlers.has(m)) this.handlers.set(m, new Set()); this.handlers.get(m).add(fn); }
  close() { try { this.ws.close(); } catch {} }
}

const broadcast = obj => { const s = "data: " + JSON.stringify(obj) + "\n\n"; for (const c of CH.clients) { try { c.write(s); } catch {} } };
const sidOf = targetId => { for (const [sid, v] of CH.sessions) if (v.targetId === targetId) return sid; return null; };
const activeSid = () => CH.active && sidOf(CH.active);

async function listTabs() {
  if (!CH.cdp) return [];
  const r = await CH.cdp.send("Target.getTargets").catch(() => ({ targetInfos: [] }));
  CH.tabs = r.targetInfos.filter(t => t.type === "page").map(t => ({ id: t.targetId, url: t.url, title: t.title }));
  if (!CH.tabs.some(t => t.id === CH.active)) CH.active = CH.tabs[0] ? CH.tabs[0].id : null;
  return CH.tabs;
}
async function broadcastTabs() { await listTabs(); broadcast({ t: "tabs", tabs: CH.tabs, active: CH.active }); }

async function startCast(sid) {
  if (!CH.cdp || !sid) return;
  try { await CH.cdp.send("Page.startScreencast", { format: "jpeg", quality: 72, maxWidth: 1440, maxHeight: 900, everyNthFrame: 1 }, sid); } catch {}
}
async function setActive(targetId) {
  CH.active = targetId;
  for (const [sid, v] of CH.sessions) {
    if (v.targetId === targetId) startCast(sid);
    else CH.cdp.send("Page.stopScreencast", {}, sid).catch(() => {});
  }
  await CH.cdp.send("Target.activateTarget", { targetId }).catch(() => {});
  broadcastTabs();
}

async function applyStealth(sid) {
  const s = CH.cdp;
  const meta = { brands: [{ brand: "Chromium", version: "141" }, { brand: "Google Chrome", version: "141" }, { brand: "Not?A_Brand", version: "24" }], fullVersion: "141.0.0.0", platform: "Windows", platformVersion: "15.0.0", architecture: "x86", model: "", mobile: false, bitness: "64", wow64: false };
  await s.send("Emulation.setUserAgentOverride", { userAgent: UA, acceptLanguage: "en-US,en;q=0.9", platform: "Win32", userAgentMetadata: meta }, sid).catch(() => {});
  await s.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" }, sid).catch(() => {});
  await s.send("Emulation.setLocaleOverride", { locale: "en-US" }, sid).catch(() => {});
  await s.send("Network.setExtraHTTPHeaders", { headers: { "accept-language": "en-US,en;q=0.9" } }, sid).catch(() => {});
  await s.send("Page.addScriptToEvaluateOnNewDocument", { source: STEALTH_JS }, sid).catch(() => {});
}

async function attach(targetId) {
  const { sessionId } = await CH.cdp.send("Target.attachToTarget", { targetId, flatten: true });
  CH.sessions.set(sessionId, { targetId });
  for (const m of ["Page.enable", "Runtime.enable", "Network.enable"]) await CH.cdp.send(m, {}, sessionId).catch(() => {});
  await applyStealth(sessionId);
  if (targetId === CH.active) startCast(sessionId);
  return sessionId;
}

async function newTarget(url = "about:blank") {
  const { targetId } = await CH.cdp.send("Target.createTarget", { url });
  await attach(targetId);
  await setActive(targetId);
  return targetId;
}

async function navTo(raw) {
  let url = String(raw || "").trim();
  if (!url) return;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) { /* ok */ }
  else if (/^localhost(:\d+)?(\/|$)/i.test(url)) url = "http://" + url;
  else if (/^[\w-]+(\.[\w-]+)+(\/|$)/.test(url)) url = "https://" + url;
  else url = "https://duckduckgo.com/?q=" + encodeURIComponent(url);
  let sid = activeSid();
  if (!sid) { const t = await newTarget(url); sid = sidOf(t); }
  else await CH.cdp.send("Page.navigate", { url }, sid).catch(() => {});
}

const KEYMAP = { Enter: ["Enter", "Enter", 13], Backspace: ["Backspace", "Backspace", 8], Tab: ["Tab", "Tab", 9], Escape: ["Escape", "Escape", 27], ArrowUp: ["ArrowUp", "ArrowUp", 38], ArrowDown: ["ArrowDown", "ArrowDown", 40], ArrowLeft: ["ArrowLeft", "ArrowLeft", 37], ArrowRight: ["ArrowRight", "ArrowRight", 39], Home: ["Home", "Home", 36], End: ["End", "End", 35], PageUp: ["PageUp", "PageUp", 33], PageDown: ["PageDown", "PageDown", 34], Delete: ["Delete", "Delete", 46], F5: ["F5", "F5", 116], F11: ["F11", "F11", 122] };

async function sendKey(spec) {
  const sid = activeSid(); if (!sid) return;
  const parts = String(spec).split("+");
  const name = parts.pop();
  let mods = 0;
  for (const p of parts) {
    const l = p.toLowerCase();
    if (l === "control" || l === "ctrl") mods |= 2;
    if (l === "shift") mods |= 8;
    if (l === "alt") mods |= 1;
    if (l === "meta") mods |= 4;
  }
  const known = KEYMAP[name];
  const key = known ? known[0] : name;
  const code = known ? known[1] : (name.length === 1 ? "Key" + name.toUpperCase() : name);
  const vk = known ? known[2] : name.toUpperCase().charCodeAt(0);
  await CH.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods }, sid).catch(() => {});
  await CH.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods }, sid).catch(() => {});
}

async function chromeStart() {
  if (CH.running && CH.cdp) return { ok: true };
  const bin = chromeBin();
  if (!bin) throw new Error("no chrome binary — run the install line, or set CHROME_BIN");
  await ensureXvfb();
  const args = [
    "--no-sandbox", "--remote-debugging-port=9222",
    "--user-data-dir=" + PROFILE,
    "--no-first-run", "--no-default-browser-check", "--no-service-autorun",
    "--disable-blink-features=AutomationControlled",
    "--disable-features=Translate,OptimizationHints,MediaRouter,AcceptCHFrame",
    "--disable-dev-shm-usage", "--disable-gpu", "--disable-backgrounding-occluded-windows",
    "--window-size=1440,900", "--window-position=0,0",
    "--lang=en-US", "--accept-lang=en-US,en;q=0.9",
    "--user-agent=" + UA,
    "about:blank"
  ];
  if (CH.proxy) args.unshift("--proxy-server=" + CH.proxy);
  CH.proc = spawn(bin, args, { env: { ...process.env, DISPLAY: XV }, stdio: ["ignore", "pipe", "pipe"] });
  CH.proc.stderr.on("data", d => { const s = d.toString(); if (/error|fail/i.test(s)) broadcast({ t: "meta", note: s.slice(0, 200) }); });
  CH.proc.on("exit", () => {
    CH.running = false; CH.cdp = null; CH.sessions.clear();
    broadcast({ t: "dead", why: "chrome exited" });
    broadcastTabs().catch(() => {});
  });

  let wsUrl = null;
  for (let i = 0; i < 100; i++) {
    await new Promise(r => setTimeout(r, 150));
    try {
      const r = await fetch("http://127.0.0.1:9222/json/version", { signal: AbortSignal.timeout(800) });
      const j = await r.json();
      wsUrl = j.webSocketDebuggerUrl;
      if (wsUrl) break;
    } catch {}
  }
  if (!wsUrl) throw new Error("chrome debug port never opened");

  CH.cdp = new CDP(wsUrl);
  await CH.cdp.connect();
  CH.running = true;

  CH.cdp.on("Target.targetCreated", p => { if (p.targetInfo.type === "page") broadcastTabs(); });
  CH.cdp.on("Target.targetDestroyed", () => broadcastTabs());
  CH.cdp.on("Target.targetInfoChanged", () => broadcastTabs());
  CH.cdp.on("Page.screencastFrame", (p, sid) => {
    if (CH.sessions.get(sid)?.targetId !== CH.active) return;
    broadcast({ t: "frame", d: p.data });
    CH.cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }, sid).catch(() => {});
  });
  CH.cdp.on("Page.frameNavigated", p => {
    if (p.frame && !p.frame.parentId) broadcast({ t: "meta", url: p.frame.url, downloads: [...CH.downloads.values()], mode: "headful", display: CH.display, displayReady: CH.displayReady });
    broadcastTabs();
  });
  CH.cdp.on("Browser.downloadWillBegin", p => {
    const rec = { id: p.guid, name: p.suggestedFilename, bytes: 0, state: "saving", ts: Date.now(), file: path.join(DL, p.guid) };
    CH.downloads.set(rec.id, rec);
    broadcast({ t: "dl", rec });
  });
  CH.cdp.on("Browser.downloadProgress", p => {
    const rec = CH.downloads.get(p.guid);
    if (!rec) return;
    rec.bytes = p.receivedBytes || rec.bytes;
    rec.state = p.state === "completed" ? "ready" : p.state === "canceled" ? "failed" : "saving";
    if (rec.state === "failed") rec.error = "cancelled";
    broadcast({ t: "dl", rec });
  });

  await CH.cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
  await CH.cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: DL, eventsEnabled: true }).catch(() => {});

  const targets = await CH.cdp.send("Target.getTargets").catch(() => ({ targetInfos: [] }));
  const first = targets.targetInfos.find(t => t.type === "page");
  if (first) { await attach(first.targetId); await setActive(first.targetId); }
  else await newTarget("about:blank");

  /* warm-up: let DDG plant its challenge cookie in the persistent profile */
  setTimeout(() => { navTo("https://duckduckgo.com/").catch(() => {}); }, 600);

  return { ok: true, display: CH.display, displayReady: CH.displayReady };
}

async function chromeClose() {
  for (const c of CH.clients) { try { c.end(); } catch {} }
  CH.clients.clear();
  if (CH.cdp) { CH.cdp.close(); CH.cdp = null; }
  CH.sessions.clear();
  CH.running = false;
  CH.active = null;
  if (CH.proc) { try { CH.proc.kill("SIGTERM"); } catch {} CH.proc = null; }
}

async function chromeSave() {
  const sid = activeSid();
  if (!sid) throw new Error("no tab");
  const r = await CH.cdp.send("Runtime.evaluate", { expression: "document.documentElement.outerHTML", returnByValue: true }, sid);
  const html = r.result?.value || "";
  const id = crypto.randomBytes(6).toString("hex");
  const name = "page-" + new Date().toISOString().replace(/[:.]/g, "-") + ".html";
  const file = path.join(DL, id + ".html");
  await fsp.writeFile(file, html);
  const rec = { id, name, bytes: Buffer.byteLength(html), state: "ready", ts: Date.now(), file };
  CH.downloads.set(id, rec);
  broadcast({ t: "dl", rec });
  return rec;
}

/* ------------------------------------------------------------------ router */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  const p = u.pathname;
  const m = req.method;

  if (m === "OPTIONS") {
    res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type,x-mr-cookie", "access-control-allow-methods": "GET,POST,DELETE,OPTIONS" });
    return res.end();
  }

  try {
    if (p === "/" || p === "/index.html") {
      const html = await fsp.readFile(INDEX);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(html);
    }
    if (p === "/fetch") return await handleFetch(req, res, u);

    if (p === "/api/pads" && m === "GET") return await padList(res);
    const padM = /^\/api\/pads\/([\w-]{1,60})$/.exec(p);
    if (padM) {
      if (m === "GET") return await padGet(res, padM[1]);
      if (m === "POST") return await padPut(req, res, padM[1]);
      if (m === "DELETE") { await fsp.rm(padPath(padM[1]), { force: true }); return json(res, 200, { ok: true }); }
    }
    if (p === "/api/pad") {
      if (m === "GET") return await padGet(res, "default");
      if (m === "POST") return await padPut(req, res, "default");
    }

    if (p === "/api/venice/accounts") {
      if (m === "GET") return json(res, 200, { accounts: vState.accounts, limit: VLIMIT, lastError: vState.lastError });
      if (m === "POST") {
        const b = parseJson(await readBody(req));
        const key = (b.key || b.cookie || "").trim();
        if (!key) return json(res, 400, { error: "key or cookie required" });
        const acct = { id: crypto.randomBytes(4).toString("hex"), kind: b.key ? "key" : "wallet", key, label: (b.label || "").trim() || "manual " + key.slice(0, 6), sentToday: 0, day: vToday(), limit: VLIMIT, lastUsed: null, dead: false, exhausted: false };
        vState.accounts.push(acct); vState.lastError = null; await vSave();
        return json(res, 200, { account: acct });
      }
    }
    const vDel = /^\/api\/venice\/accounts\/([\w-]+)$/.exec(p);
    if (vDel && m === "DELETE") {
      vState.accounts = vState.accounts.filter(a => a.id !== vDel[1]);
      await vSave();
      return json(res, 200, { ok: true });
    }
    if (p === "/api/venice/provision" && m === "POST") {
      const b = parseJson(await readBody(req));
      return json(res, 200, await vProvision(Math.max(1, Math.min(10, Number(b.want) || 1))));
    }
    if (p === "/api/venice/chat" && m === "POST") return await vChat(req, res);
    if (p === "/api/venice/diag") return json(res, 200, { accounts: vState.accounts.map(a => ({ id: a.id, kind: a.kind, label: a.label, sentToday: a.sentToday, dead: a.dead, exhausted: a.exhausted })), lastError: vState.lastError, path: process.env.VENICE_CHAT_PATH || "default", keysInEnv: (process.env.VENICE_KEYS || "").split(/[,\s]+/).filter(Boolean).length });

    if (p === "/api/chrome/start" && m === "POST") return json(res, 200, await chromeStart());
    if (p === "/api/chrome/close" && m === "POST") { await chromeClose(); return json(res, 200, { ok: true }); }
    if (p === "/api/chrome/open" && m === "POST") {
      if (!CH.cdp) await chromeStart();
      const b = parseJson(await readBody(req));
      await navTo(b.url);
      return json(res, 200, { ok: true });
    }
    if (p === "/api/chrome/act" && m === "POST") {
      const sid = activeSid();
      if (!sid) return json(res, 400, { error: "no tab" });
      const b = parseJson(await readBody(req));
      if (b.kind === "click" || b.kind === "dblclick") {
        const n = b.kind === "dblclick" ? 2 : 1;
        await CH.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: b.x, y: b.y, button: "left", clickCount: n }, sid).catch(() => {});
        await CH.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", clickCount: n }, sid).catch(() => {});
      } else if (b.kind === "wheel") {
        await CH.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: b.x, y: b.y, deltaX: b.dx || 0, deltaY: b.dy || 0 }, sid).catch(() => {});
      } else if (b.kind === "type") {
        await CH.cdp.send("Input.insertText", { text: String(b.text || "") }, sid).catch(() => {});
      } else if (b.kind === "key") {
        await sendKey(b.key);
      } else if (b.kind === "reload") {
        await CH.cdp.send("Page.reload", {}, sid).catch(() => {});
      } else if (b.kind === "back") {
        await CH.cdp.send("Runtime.evaluate", { expression: "history.back()" }, sid).catch(() => {});
      } else if (b.kind === "forward") {
        await CH.cdp.send("Runtime.evaluate", { expression: "history.forward()" }, sid).catch(() => {});
      }
      return json(res, 200, { ok: true });
    }
    if (p === "/api/chrome/tab" && m === "POST") {
      if (!CH.cdp) return json(res, 400, { error: "browser not running" });
      const b = parseJson(await readBody(req));
      if (b.kind === "new") await newTarget("about:blank");
      else if (b.kind === "close" && b.id) {
        await CH.cdp.send("Target.closeTarget", { targetId: b.id }).catch(() => {});
        await new Promise(r => setTimeout(r, 200));
        await broadcastTabs();
        const sid = activeSid();
        if (sid) startCast(sid);
      } else if (b.kind === "activate" && b.id) await setActive(b.id);
      return json(res, 200, { ok: true, tabs: await listTabs(), active: CH.active });
    }
    if (p === "/api/chrome/cookies" && m === "POST") {
      const sid = activeSid();
      if (!sid) return json(res, 400, { error: "no tab" });
      const b = parseJson(await readBody(req));
      const list = (b.cookies || []).filter(c => c && c.name);
      if (!list.length) return json(res, 400, { error: "no cookies" });
      const cur = await CH.cdp.send("Runtime.evaluate", { expression: "location.href", returnByValue: true }, sid).catch(() => ({}));
      let host = "my.mail.ru";
      try { host = new URL(cur.result?.value || "https://my.mail.ru").hostname; } catch {}
      await CH.cdp.send("Network.setCookies", { cookies: list.map(c => ({ name: c.name, value: c.value, domain: "." + host.replace(/^www\./, ""), path: "/", secure: true, httpOnly: false })) }, sid).catch(() => {});
      return json(res, 200, { added: list.length });
    }
    if (p === "/api/chrome/save" && m === "POST") return json(res, 200, { rec: await chromeSave() });
    if (p === "/api/chrome/state") {
      return json(res, 200, { running: CH.running, mode: "headful", display: CH.display, displayReady: CH.displayReady, tabs: CH.tabs, active: CH.active, downloads: [...CH.downloads.values()], meta: { url: "" }, proxy: CH.proxy });
    }
    if (p === "/api/chrome/proxy" && m === "POST") {
      const b = parseJson(await readBody(req));
      CH.proxy = String(b.proxy || "").trim();
      return json(res, 200, { proxy: CH.proxy, note: "applies on next start" });
    }
    if (p === "/api/chrome/clear" && m === "POST") {
      for (const d of CH.downloads.values()) { try { await fsp.rm(d.file, { force: true }); } catch {} }
      CH.downloads.clear();
      return json(res, 200, { ok: true });
    }
    const dlM = /^\/api\/chrome\/dl\/([\w-]+)(\/delete)?$/.exec(p);
    if (dlM) {
      const rec = CH.downloads.get(dlM[1]);
      if (!rec) return json(res, 404, { error: "unknown download" });
      if (dlM[2]) {
        await fsp.rm(rec.file, { force: true }).catch(() => {});
        CH.downloads.delete(rec.id);
        return json(res, 200, { ok: true });
      }
      const buf = await fsp.readFile(rec.file).catch(() => null);
      if (!buf) return json(res, 404, { error: "file gone" });
      res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="' + rec.name.replace(/"/g, "") + '"', "content-length": buf.length });
      return res.end(buf);
    }
    if (p === "/api/chrome/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "access-control-allow-origin": "*" });
      res.write("retry: 1500\n\n");
      CH.clients.add(res);
      res.write("data: " + JSON.stringify({ t: "meta", url: "", downloads: [...CH.downloads.values()], mode: "headful", display: CH.display, displayReady: CH.displayReady }) + "\n\n");
      broadcastTabs().catch(() => {});
      const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15000);
      req.on("close", () => { clearInterval(ping); CH.clients.delete(res); });
      return;
    }

    json(res, 404, { error: "no route " + p });
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log("loli finder server on http://localhost:" + PORT);
  console.log("chrome bin: " + (chromeBin() || "MISSING — install chrome"));
  console.log("proxy: " + (CH.proxy || "none"));
});
