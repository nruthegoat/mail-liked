"use strict";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER_BUILD = "v6.1-server";
const PORT = process.env.PORT || 8787;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const UA_MOBILE = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36";
const ALLOW = /(^|\.)(mail\.ru|my\.mail\.ru|foto\.mail\.ru|cdn-vk\.net)$/i;

const VENICE_BASE = process.env.VENICE_BASE || "https://venice.ai";
const VENICE_CHAT = process.env.VENICE_CHAT_PATH || "/api/chat";
const VENICE_DAILY = Number(process.env.VENICE_DAILY || 10);
const STORE_FILE = path.join(ROOT, "venice-accounts.json");
const PAD_FILE = path.join(ROOT, process.env.PAD_FILE || ".pad.b64");

const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, ".data");
const DL_DIR = path.join(DATA_DIR, "downloads");
const DL_INDEX = path.join(DL_DIR, "index.json");
const PROFILE_DIR = path.join(DATA_DIR, "chrome-profile");
for (const d of [DATA_DIR, DL_DIR, PROFILE_DIR]) { try{ fs.mkdirSync(d, { recursive: true }); }catch{} }

const CHANNEL = process.env.CHROME_CHANNEL || "chrome";
const CHROME_TZ = process.env.CHROME_TZ || "Europe/Moscow";
const CHROME_GEO = { latitude: 55.7558, longitude: 37.6173 };
const VIEW_W = 1440, VIEW_H = 900;
const FRAME_MIN_MS = 60;
const DL_CAP = 300;
const DISPLAY_BASE = 90;

const padRev = () => { try{ const st = fs.statSync(PAD_FILE); return Math.round(st.mtimeMs) + ":" + st.size; }catch{ return "0:0"; } };

const log = (...a) => console.log(new Date().toISOString(), ...a);
process.on("uncaughtException", e => log("uncaughtException", (e && e.stack) || e));
process.on("unhandledRejection", e => log("unhandledRejection", (e && e.stack) || e));

function send(res, status, type, body){
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  try{ res.writeHead(status, { "content-type": type, "cache-control": "no-store" }); res.end(body); }
  catch(e){ log("send failed", e.message); }
}
const json = (res, status, obj) => send(res, status, "application/json; charset=utf-8", JSON.stringify(obj));

/* ---------- virtual display ---------- */
let displayReady = false;
let xvfbProc = null;

const displaySocket = n => "/tmp/.X11-unix/X" + n;

function pickDisplay(){
  for (let n = DISPLAY_BASE; n < DISPLAY_BASE + 40; n++){
    if (fs.existsSync("/tmp/.X" + n + "-lock")) continue;
    if (fs.existsSync(displaySocket(n))) continue;
    return n;
  }
  return null;
}

async function ensureDisplay(){
  if (displayReady) return true;
  if (process.env.DISPLAY){
    const n = Number(String(process.env.DISPLAY).replace(/^:/, "").split(".")[0]);
    if (!isNaN(n) && fs.existsSync(displaySocket(n))){
      displayReady = true;
      log("reusing existing DISPLAY " + process.env.DISPLAY);
      return true;
    }
  }
  const n = pickDisplay();
  if (n === null){ log("no free X display number"); return false; }
  let gone = false;
  let proc;
  try{
    proc = spawn("Xvfb", [":" + n, "-screen", "0", VIEW_W + "x" + VIEW_H + "x24", "-nolisten", "tcp", "-ac"], { stdio: "ignore" });
  }catch(e){ log("Xvfb spawn failed", e.message); return false; }
  proc.on("error", e => { gone = true; log("Xvfb error", e.message); });
  proc.on("exit", (code, sig) => { gone = true; if (displayReady) log("Xvfb exited", code || sig); });
  for (let i = 0; i < 80; i++){
    if (gone) break;
    if (fs.existsSync(displaySocket(n))){
      process.env.DISPLAY = ":" + n;
      xvfbProc = proc;
      displayReady = true;
      log("Xvfb up on :" + n);
      return true;
    }
    await new Promise(r => setTimeout(r, 100));
  }
  try{ proc.kill(); }catch{}
  log("Xvfb did not come up — install it with: sudo apt-get install -y xvfb");
  return false;
}

function killDisplay(){
  if (!xvfbProc) return;
  try{ xvfbProc.kill("SIGTERM"); }catch{}
  xvfbProc = null;
  displayReady = false;
}
process.on("exit", killDisplay);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { killDisplay(); process.exit(0); });

/* ---------- mail.ru proxy ---------- */
function proxy(target, cookie, res, depth = 0){
  let u;
  try { u = new URL(target); } catch { return send(res, 400, "text/plain", "bad url"); }
  if (!ALLOW.test(u.hostname)) return send(res, 400, "text/plain", "host not allowed: " + u.hostname);
  const mobile = /^m\./i.test(u.hostname);
  const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
  const headers = {
    "user-agent": mobile ? UA_MOBILE : UA,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
    "referer": mobile ? "https://m.my.mail.ru/" : "https://my.mail.ru/",
    "upgrade-insecure-requests": "1"
  };
  if (cookie) headers["cookie"] = cookie;
  const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: "GET", headers, timeout: 30000 });
  res.on("close", () => { if (!res.writableEnded){ try { req.destroy(); } catch {} } });
  req.on("response", r => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && depth < 4){
      r.resume();
      return proxy(new URL(r.headers.location, u).href, cookie, res, depth + 1);
    }
    const chunks = [];
    r.on("data", c => chunks.push(c));
    r.on("error", e => log("upstream body error", u.hostname, e.message));
    r.on("end", () => {
      if (res.writableEnded || res.destroyed) return;
      try{
        res.writeHead(r.statusCode, {
          "content-type": r.headers["content-type"] || "text/html; charset=utf-8",
          "cache-control": "no-store",
          "access-control-allow-origin": "*"
        });
        res.end(Buffer.concat(chunks));
      }catch(e){ log("write failed", e.message); }
    });
  });
  req.on("timeout", () => { try { req.destroy(); } catch {} send(res, 504, "text/plain", "upstream timeout"); });
  req.on("error", e => { if (!res.headersSent) send(res, 502, "text/plain", "upstream error: " + e.message); });
  res.on("error", e => log("client error", e.message));
  req.end();
}

/* ---------- venice account vault ---------- */
let vault = [];
try{ vault = JSON.parse(fs.readFileSync(STORE_FILE, "utf8")); }catch{}
if(!Array.isArray(vault)) vault = [];
const saveVault = () => { try{ fs.writeFileSync(STORE_FILE, JSON.stringify(vault, null, 2)); } catch(e){ log("vault save failed", e.message); } };

const nid = () => Math.random().toString(36).slice(2, 10);
const publicView = a => ({
  id: a.id, label: a.label, kind: a.kind, dead: !!a.dead, exhausted: !!a.exhausted,
  sentToday: a.dayStart && Date.now() - a.dayStart < 86400000 ? a.sentToday : 0,
  limit: VENICE_DAILY, created: a.created, lastUsed: a.lastUsed
});

function rollDay(a){
  if (!a.dayStart || Date.now() - a.dayStart >= 86400000){
    a.dayStart = Date.now(); a.sentToday = 0; a.exhausted = false;
  }
}
function usable(a){ rollDay(a); return !a.dead && !a.exhausted && a.sentToday < VENICE_DAILY; }
function pick(accountId){
  if (accountId){
    const pinned = vault.find(a => a.id === accountId);
    if (pinned && usable(pinned)) return pinned;
  }
  const pool = vault.filter(usable).sort((x, y) => (x.lastUsed || 0) - (y.lastUsed || 0));
  return pool[0] || null;
}

const readJson = req => new Promise((resolve, reject) => {
  let b = "";
  req.on("data", c => { b += c; if (b.length > 40e6) reject(new Error("body too large")); });
  req.on("end", () => { try{ resolve(b ? JSON.parse(b) : {}); }catch(e){ reject(new Error("bad json")); } });
  req.on("error", reject);
});

/* ---------- diagnostics ---------- */
const INV_MAX = 300, CON_MAX = 80;
const inv = [], con = [], provisionLog = [];
const SOLVER_KEY_PRESENT = () => !!process.env.CAPSOLVER_KEY;
let provisioning = 0, provisionCooldown = 0, lastProvisionError = "";

function vd(kind, data){ inv.push({ t: Date.now(), kind, ...data }); if (inv.length > INV_MAX) inv.shift(); }
function conEvent(text){
  const t = String(text).slice(0, 220);
  const hit = con.find(c => c.text === t);
  if (hit){ hit.n++; hit.last = Date.now(); return; }
  con.push({ t: Date.now(), text: t, n: 1 });
  if (con.length > CON_MAX) con.shift();
}
function plog(text, stream){
  provisionLog.push({ t: Date.now(), stream: stream || "out", text: String(text).slice(0, 500) });
  if (provisionLog.length > 300) provisionLog.shift();
}
const vconfig = () => ({
  build: SERVER_BUILD, base: VENICE_BASE, path: VENICE_CHAT, daily: VENICE_DAILY,
  solver: SOLVER_KEY_PRESENT(), vaultSize: vault.length,
  ready: vault.filter(usable).length, provisioning,
  lastError: lastProvisionError, cooled: Date.now() < provisionCooldown,
  pad: path.basename(PAD_FILE), padRev: padRev(),
  dataDir: DATA_DIR, channel: CHANNEL, tz: CHROME_TZ,
  display: process.env.DISPLAY || "", displayReady
});

/* ---------- download index ---------- */
let dlIndex = [];
try{
  const raw = JSON.parse(fs.readFileSync(DL_INDEX, "utf8"));
  if (Array.isArray(raw)) dlIndex = raw.filter(r => r && r.id && r.name);
}catch{}
const saveDlIndex = () => {
  const tmp = DL_INDEX + ".tmp";
  try{ fs.writeFileSync(tmp, JSON.stringify(dlIndex.slice(0, DL_CAP), null, 2)); fs.renameSync(tmp, DL_INDEX); }
  catch(e){ log("dl index save failed", e.message); }
};
const dlPath = rec => path.join(DL_DIR, rec.id + "-" + rec.name);
function dlPush(rec){
  dlIndex.unshift(rec);
  while (dlIndex.length > DL_CAP){
    const drop = dlIndex.pop();
    try{ fs.unlinkSync(dlPath(drop)); }catch{}
  }
  saveDlIndex();
}
function dlDrop(id){
  const i = dlIndex.findIndex(r => r.id === id);
  if (i < 0) return false;
  const [rec] = dlIndex.splice(i, 1);
  try{ fs.unlinkSync(dlPath(rec)); }catch{}
  saveDlIndex();
  return true;
}
function sweepDownloads(){
  const keep = new Set(dlIndex.map(r => path.basename(dlPath(r))));
  try{
    for (const f of fs.readdirSync(DL_DIR)){
      if (f === "index.json" || f === "index.json.tmp") continue;
      if (!keep.has(f)) { try{ fs.unlinkSync(path.join(DL_DIR, f)); }catch{} }
    }
  }catch{}
}
sweepDownloads();

/* ---------- chat ---------- */
async function veniceChat(req, res){
  let body;
  try{ body = await readJson(req); }catch(e){ return json(res, 400, { error: e.message }); }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) return json(res, 400, { error: "no messages" });
  const model = body.model || "venice-uncensored-1-2";

  vd("request", {
    model, msgs: messages.length,
    chars: messages.reduce((n, m) => n + (m.content || "").length, 0),
    imgs: messages.reduce((n, m) => n + (m.images ? m.images.length : 0), 0),
    pinned: body.accountId || null
  });

  let rotated = false;
  let lastError = "no accounts with quota";
  for (let attempt = 0; attempt < 4; attempt++){
    const acct = pick(body.accountId);
    if (!acct) break;
    rollDay(acct);
    const t0 = Date.now();
    let up;
    try{
      up = await fetch(VENICE_BASE + VENICE_CHAT, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept": "text/event-stream, application/json",
          "cookie": acct.cookie,
          "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
          "origin": VENICE_BASE,
          "referer": VENICE_BASE + "/chat"
        },
        body: JSON.stringify({
          requestId: nid(),
          model,
          messages: messages.map(m => ({
            role: m.role,
            content: m.images && m.images.length
              ? [{ type: "text", text: m.content || "" },
                 ...m.images.map(u => ({ type: "image_url", image_url: { url: u } }))]
              : (m.content || "")
          })),
          stream: true, temperature: 0.7, topP: 0.9, maxTokens: 4096, stripThinkingResponse: false
        })
      });
    }catch(e){
      lastError = "upstream: " + e.message;
      vd("fetch-error", { acct: acct.id, err: e.message });
      await new Promise(r => setTimeout(r, 600));
      continue;
    }

    const ctype = up.headers.get("content-type") || "";
    if (up.status === 401 || up.status === 403){
      acct.dead = true; saveVault();
      lastError = "account dead (" + up.status + ")";
      vd("dead", { acct: acct.id, status: up.status });
      log("venice", acct.id, "dead", up.status);
      continue;
    }
    if (up.status === 429 || up.status === 402){
      acct.exhausted = true; acct.sentToday = VENICE_DAILY; saveVault();
      lastError = "account spent (" + up.status + ")";
      vd("spent", { acct: acct.id, status: up.status });
      log("venice", acct.id, "spent", up.status);
      continue;
    }
    if (!up.ok){
      const errText = await up.text().catch(() => "");
      lastError = "HTTP " + up.status + " " + errText.slice(0, 160);
      vd("upstream-error", { acct: acct.id, status: up.status, ctype, body: errText.slice(0, 600) });
      if (/text\/html/.test(ctype)) vd("contract-mismatch", { why: "html body on error", status: up.status });
      continue;
    }
    if (/text\/html/.test(ctype)) vd("contract-mismatch", { why: "200 text/html — likely a page, not the API", path: VENICE_CHAT });

    res.writeHead(200, {
      "content-type": ctype || "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-venice-account": acct.label || acct.id,
      "x-venice-rotated": rotated ? "1" : "0"
    });

    acct.sentToday += 1;
    acct.lastUsed = Date.now();
    if (acct.sentToday >= VENICE_DAILY) acct.exhausted = true;
    saveVault();
    vd("served", { acct: acct.id, status: 200, ctype, rotated });

    let bytes = 0, first = true;
    try{
      for await (const chunk of up.body){
        if (first){ vd("first-bytes", { head: Buffer.from(chunk).toString("utf8").slice(0, 240) }); first = false; }
        bytes += chunk.length;
        res.write(chunk);
      }
    }catch(e){ vd("stream-broke", { err: e.message, bytes }); log("stream broke", e.message); }
    vd("stream-end", { bytes, acct: acct.id, ms: Date.now() - t0 });
    res.end();
    log("venice", acct.id, "served", messages.length, "msgs in", Date.now() - t0, "ms");
    return;
  }
  vd("gave-up", { err: lastError });
  json(res, 429, { error: lastError });
}

/* ---------- provisioning ---------- */
const PROVISION_MAX = 2, PROVISION_TIMEOUT = 90000, PROVISION_COOLDOWN = 20000, STEP = 3500;
const CLICKABLE = "button, a, [role=button], [role=link], input[type=submit], [class*=wallet], [class*=provider], [class*=sso]";

async function inventory(page, step){
  try{
    const r = await page.evaluate(sel => {
      const out = [];
      let i = 0;
      for (const el of document.querySelectorAll(sel)){
        if (i++ > 150) break;
        const label = (el.innerText || el.value || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
        if (!label || label.length > 90) continue;
        const vis = el.offsetParent !== null || el.getClientRects().length;
        out.push([el.tagName.toLowerCase(), el.getAttribute("role") || "-", vis ? "vis" : "hid",
          (el.className || "").toString().slice(0, 50), label.slice(0, 70)].join(" | "));
      }
      return { url: location.href, items: out };
    }, CLICKABLE);
    vd("inventory", { step, url: r.url, n: r.items.length, items: r.items.slice(0, 70) });
    return r;
  }catch(e){ vd("inventory", { step, err: e.message }); return { url: "?", items: [] }; }
}

async function clickAny(page, pattern, label){
  try{
    const hit = await page.evaluate(([sel, src]) => {
      const re = new RegExp(src, "i");
      const els = [...document.querySelectorAll(sel)];
      const el = els.find(e => re.test(e.innerText || e.value || e.getAttribute("aria-label") || ""));
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      el.click();
      return (el.innerText || el.value || "").trim().slice(0, 60);
    }, [CLICKABLE, pattern.source]);
    vd("provision-click", { label, hit });
    plog("click " + label + " → " + (hit || "MISS"));
    return hit;
  }catch(e){ vd("provision-click", { label, err: e.message }); return null; }
}

async function shot(page, name){
  try{ await page.screenshot({ path: path.join(ROOT, name), fullPage: true }); }catch(e){}
}

async function solveTurnstile(sitekey, url){
  const key = process.env.CAPSOLVER_KEY;
  if (!key) return null;
  try{
    const create = await fetch("https://api.capsolver.com/createTask", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientKey: key, task: { type: "AntiTurnstileTaskProxyLess", websiteURL: url, websiteKey: sitekey } })
    }).then(r => r.json());
    if (!create.taskId){ vd("solver-error", { why: "no taskId", res: create }); return null; }
    for (let i = 0; i < 40; i++){
      await new Promise(r => setTimeout(r, 1500));
      const r = await fetch("https://api.capsolver.com/getTaskResult", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientKey: key, taskId: create.taskId })
      }).then(x => x.json());
      if (r.status === "ready") return r.solution?.token || null;
      if (r.status === "failed"){ vd("solver-error", { why: "task failed", res: r }); return null; }
    }
    vd("solver-error", { why: "timeout" });
  }catch(e){ vd("solver-error", { err: e.message }); }
  return null;
}

function attachConsole(page){
  page.on("console", m => { if (m.type() === "error") conEvent(m.text()); });
  page.on("pageerror", e => conEvent("pageerror: " + e.message));
}

async function provisionOne(){
  const { chromium } = await import("playwright");
  const { Wallet } = await import("ethers");
  const wallet = Wallet.createRandom();
  vd("provision-addr", { addr: wallet.address });

  await ensureDisplay();
  const browser = await chromium.launch({
    headless: !displayReady,
    channel: CHANNEL === "chrome" ? "chrome" : undefined,
    args: ["--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-dev-shm-usage"]
  });
  const kill = setTimeout(() => { try{ browser.close(); }catch{} }, PROVISION_TIMEOUT);
  let closed = false;

  try{
    const ctx = await browser.newContext({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36", viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: CHROME_TZ });
    ctx.on("close", () => { closed = true; });

    await ctx.addInitScript(`
      window.__vnAddr = "${wallet.address}";
      const fire = (n, a) => { try{ (window.ethereum._handlers[n] || []).forEach(f => f(a)); }catch(e){} };
      window.ethereum = {
        isMetaMask: true, isConnected(){ return true; }, _handlers: {},
        on(n, f){ (this._handlers[n] = this._handlers[n] || []).push(f); },
        removeListener(n, f){ this._handlers[n] = (this._handlers[n] || []).filter(x => x !== f); },
        removeAllListeners(){ this._handlers = {}; },
        async request({ method, params }){
          if (method === "eth_requestAccounts"){
            setTimeout(() => { fire("connect", { chainId: "0x1" }); fire("accountsChanged", [window.__vnAddr]); }, 0);
            return [window.__vnAddr];
          }
          if (method === "eth_accounts") return [window.__vnAddr];
          if (method === "eth_chainId") return "0x1";
          if (method === "net_version") return "1";
          if (method === "eth_blockNumber") return "0x1";
          if (method === "personal_sign" || method === "eth_sign") return await window.__vnSign(params[0]);
          if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
          if (method === "wallet_getCapabilities") return {};
          return null;
        }
      };
      window.__isInjected = true;
    `);
    await ctx.exposeFunction("__vnSign", m => wallet.signMessage(m));

    const page = await ctx.newPage();
    attachConsole(page);
    ctx.on("page", attachConsole);

    let reached = null;
    for (const entry of ["/sign-up", "/sign-in"]){
      if (closed) break;
      await page.goto(VENICE_BASE + entry, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(STEP);
      await clickAny(page, /accept all|accept|agree|got it|allow all|^ok$/i, "consent");
      await page.waitForTimeout(800);
      await inventory(page, "entry" + entry);
      await shot(page, "provision-step1.png");
      if (await clickAny(page, /wallet|web3|crypto|ethereum|metamask/i, "wallet-entry")){ reached = entry; break; }
    }
    if (!reached){
      await shot(page, "provision-fail.png");
      plog("no wallet entry on sign-up or sign-in", "err");
      return null;
    }
    await page.waitForTimeout(STEP);
    await inventory(page, "after-entry");
    await shot(page, "provision-step2.png");

    await clickAny(page, /browser wallet|injected|browser extension|metamask|browser|extension/i, "provider");
    await page.waitForTimeout(STEP);
    await inventory(page, "after-provider");
    await shot(page, "provision-step3.png");

    await clickAny(page, /^(sign|sign in|verify|continue|approve|confirm|authorize)$/i, "confirm");
    await page.waitForTimeout(STEP);

    const sitekey = await page.evaluate(() => {
      const el = document.querySelector("[data-sitekey], .cf-turnstile");
      return el && el.getAttribute("data-sitekey");
    }).catch(() => null);
    if (sitekey){
      vd("provision-turnstile", { sitekey });
      const token = await solveTurnstile(sitekey, page.url());
      if (token){
        await page.evaluate(t => {
          const input = document.querySelector('[name="cf-turnstile-response"]');
          if (input){ input.value = t; input.dispatchEvent(new Event("change", { bubbles: true })); }
        }, token).catch(() => {});
        vd("provision-token", { ok: true });
        await page.waitForTimeout(STEP);
      } else vd("provision-token", { ok: false });
    }

    for (let i = 0; i < 18; i++){
      if (closed) break;
      await new Promise(r => setTimeout(r, 1500));
      const cookies = await ctx.cookies(VENICE_BASE).catch(() => null);
      if (!cookies) break;
      const url = page.url();
      if (cookies.length >= 2 && !/sign-(in|up)/.test(url)){
        vd("provision-ok-url", { url });
        return cookies.map(c => `${c.name}=${c.value}`).join("; ");
      }
    }
    await shot(page, "provision-fail.png");
    await inventory(page, "final");
    plog("no session — see provision-fail.png + step shots", "err");
    return null;
  } finally {
    clearTimeout(kill);
    if (!closed) { try{ await browser.close(); }catch{} }
  }
}

function provision(want){
  if (Date.now() < provisionCooldown) return 0;
  const need = Math.max(0, Math.min(want || 1, PROVISION_MAX - provisioning));
  for (let i = 0; i < need; i++){
    provisioning++;
    plog("job start (" + provisioning + " in flight)");
    provisionOne()
      .then(cookie => {
        if (!cookie){
          vd("provision-fail", { why: "no session established" });
          plog("no session established", "err");
          lastProvisionError = "no session established";
          provisionCooldown = Date.now() + PROVISION_COOLDOWN;
          return;
        }
        const acct = {
          id: nid(), label: "wallet-" + nid(), kind: "wallet", cookie,
          created: Date.now(), lastUsed: 0, sentToday: 0, dayStart: Date.now(),
          dead: false, exhausted: false
        };
        vault.push(acct); saveVault();
        vd("provision-ok", { id: acct.id, total: vault.length });
        plog("ok — " + acct.id + " (" + vault.length + " total)");
        log("provision ok", vault.length, "total");
        lastProvisionError = ""; provisionCooldown = 0;
      })
      .catch(e => {
        vd("provision-fail", { err: e.message });
        plog("failed: " + e.message, "err");
        lastProvisionError = e.message;
        provisionCooldown = Date.now() + PROVISION_COOLDOWN;
        log("provision failed", e.message);
      })
      .finally(() => { provisioning--; });
  }
  return need;
}

async function inspectPage(){
  const { chromium } = await import("playwright");
  await ensureDisplay();
  const browser = await chromium.launch({ headless: !displayReady, args: ["--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-dev-shm-usage"] });
  try{
    const ctx = await browser.newContext({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36", viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: CHROME_TZ });
    await ctx.addInitScript("window.ethereum = { isMetaMask: true, async request(){ return null; }, on(){}, removeListener(){} };");
    const page = await ctx.newPage();
    attachConsole(page);
    const out = [];
    for (const entry of ["/sign-up", "/sign-in"]){
      await page.goto(VENICE_BASE + entry, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(3000);
      const r = await inventory(page, "inspect" + entry);
      out.push({ entry, ...r });
      await shot(page, "inspect" + entry.replace(/\//g, "-") + ".png");
    }
    return out;
  } finally { try{ await browser.close(); }catch{} }
}

/* ================= chrome container ================= */
let CH = null;

const safeName = s => String(s || "file").replace(/[^\w.\-]+/g, "_").slice(0, 120) || "file";

function absUrl(v){
  const s = String(v || "").trim();
  if (!s) return "about:blank";
  if (/^(https?|about|data|file):/i.test(s)) return s;
  if (/^[\w.\-]+\.[a-z]{2,}([/:?#]|$)/i.test(s)) return "https://" + s;
  return "https://duckduckgo.com/?q=" + encodeURIComponent(s);
}

function chBroadcast(msg){
  if (!CH) return;
  const line = "data: " + JSON.stringify(msg) + "\n\n";
  for (const res of CH.sse){ try { res.write(line); } catch {} }
}

const activePage = s => (s && s.active ? s.pages.get(s.active) : null);

async function chMeta(){
  if (!CH) return { url: "", title: "", running: false, mode: "", display: process.env.DISPLAY || "", displayReady, downloads: dlIndex.slice(0, 60), tabs: [], active: null };
  let title = "";
  const p = activePage(CH);
  if (p){ try { title = await p.title(); } catch {} }
  return { url: p ? p.url() : "", title, running: true, mode: CH.mode, display: process.env.DISPLAY || "", displayReady, downloads: dlIndex.slice(0, 60), tabs: chTabs(), active: CH.active };
}

function chTabs(){
  if (!CH) return [];
  return CH.order.map(id => {
    const p = CH.pages.get(id);
    return { id, url: p ? p.url() : "", title: CH.titles.get(id) || "" };
  });
}
function chSendTabs(){ chBroadcast({ t: "tabs", tabs: chTabs(), active: CH ? CH.active : null }); }

async function engineVersion(){
  const { chromium } = await import("playwright");
  const bins = [process.env.CHROME_BIN, "google-chrome-stable", "google-chrome"].filter(Boolean);
  for (const b of bins){
    try{
      const out = execFileSync(b, ["--version"], { encoding: "utf8", timeout: 8000 });
      const m = /(\d+\.\d+\.\d+\.\d+)/.exec(out);
      if (m) return m[1];
    }catch{}
  }
  try{
    const out = execFileSync(chromium.executablePath(), ["--version"], { encoding: "utf8", timeout: 8000 });
    const m = /(\d+\.\d+\.\d+\.\d+)/.exec(out);
    if (m) return m[1];
  }catch{}
  return "141.0.0.0";
}

async function chRegister(page){
  const s = CH;
  if (!s || s.pages.has(page)) return;
  const id = nid();
  s.pages.set(id, page);
  s.order.push(id);
  if (!s.active) s.active = id;

  page.on("download", async d => {
    const rec = { id: nid(), name: safeName(d.suggestedFilename()), url: d.url(), ts: Date.now(), state: "saving", bytes: 0 };
    dlPush(rec);
    chBroadcast({ t: "dl", rec });
    try{
      await d.saveAs(dlPath(rec));
      try { rec.bytes = fs.statSync(dlPath(rec)).size; } catch {}
      rec.state = "ready";
      log("download", rec.name, rec.bytes);
    }catch(e){ rec.state = "failed"; rec.error = e.message; log("download failed", e.message); }
    saveDlIndex();
    chBroadcast({ t: "dl", rec });
  });

  const sync = async () => {
    try{ s.titles.set(id, (await page.title()).slice(0, 120)); }catch{}
    chSendTabs();
    if (s.active === id) chBroadcast({ t: "meta", url: page.url(), mode: s.mode, display: process.env.DISPLAY || "", displayReady });
  };
  page.on("framenavigated", f => { if (f === page.mainFrame()) sync(); });
  page.on("load", sync);
  page.on("crash", () => chBroadcast({ t: "dead", why: "page crashed" }));

  page.on("close", () => {
    if (!CH || CH !== s) return;
    s.pages.delete(id);
    s.order = s.order.filter(x => x !== id);
    s.titles.delete(id);
    try{ s.cdp.get(id)?.detach(); }catch{}
    s.cdp.delete(id);
    if (s.active === id){
      s.active = s.order[0] || null;
      const next = activePage(s);
      if (next) next.bringToFront().catch(() => {});
      else chNewTab().catch(() => {});
    }
    chSendTabs();
  });

  try{
    const cdp = await s.ctx.newCDPSession(page);
    s.cdp.set(id, cdp);
    cdp.on("Page.screencastFrame", ev => {
      try { cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }); } catch {}
      if (s.active !== id) return;
      const now = Date.now();
      if (now - s.last < FRAME_MIN_MS) return;
      s.last = now;
      chBroadcast({ t: "frame", d: ev.data });
    });
    await cdp.send("Page.enable");
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: VIEW_W, maxHeight: VIEW_H });
  }catch(e){ log("screencast failed", e.message); }

  chSendTabs();
  if (s.active === id) chBroadcast({ t: "meta", url: page.url(), mode: s.mode, display: process.env.DISPLAY || "", displayReady });
}

async function chNewTab(url){
  if (!CH) throw new Error("no browser");
  const page = await CH.ctx.newPage();
  await chRegister(page);
  if (url) await page.goto(absUrl(url), { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
  await chActivate(CH, CH.active);
  return page;
}

async function chActivate(s, id){
  if (!s || !s.pages.has(id)) return;
  s.active = id;
  const p = s.pages.get(id);
  try{ await p.bringToFront(); }catch{}
  try{ await s.cdp.get(id)?.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: VIEW_W, maxHeight: VIEW_H }); }catch{}
  chSendTabs();
  chBroadcast({ t: "meta", url: p.url(), mode: s.mode, display: process.env.DISPLAY || "", displayReady });
}

async function chStart(){
  if (CH && CH.ctx){ try{ CH.ctx.pages(); return CH; }catch{ CH = null; } }
  let chromium;
  try { ({ chromium } = await import("playwright")); }
  catch (e){ throw new Error("playwright is not installed — run: npm i playwright && npx playwright install --with-deps chromium"); }

  const haveDisplay = await ensureDisplay();
  const ver = await engineVersion();
  const ua = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
  const baseOpts = {
    viewport: null, acceptDownloads: true, locale: "ru-RU", timezoneId: CHROME_TZ,
    geolocation: CHROME_GEO, permissions: ["geolocation"], userAgent: ua, ignoreHTTPSErrors: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox", "--disable-dev-shm-usage",
      "--window-size=" + VIEW_W + "," + VIEW_H,
      "--window-position=0,0",
      "--lang=ru-RU",
      "--disable-features=Translate,MediaRouter",
      "--no-first-run", "--no-default-browser-check"
    ]
  };
  const tries = [];
  if (CHANNEL === "chrome" && haveDisplay) tries.push({ headless: false, channel: "chrome", tag: "headful+chrome" });
  if (haveDisplay) tries.push({ headless: false, tag: "headful+chromium" });
  tries.push({ headless: true, tag: "headless+chromium" });

  let ctx = null, mode = "";
  for (const t of tries){
    const opts = { ...baseOpts };
    if (t.channel) opts.channel = t.channel;
    opts.headless = t.headless;
    try{
      ctx = await chromium.launchPersistentContext(PROFILE_DIR, opts);
      mode = t.tag;
      break;
    }catch(e){ log("launch attempt failed", t.tag, e.message); }
  }
  if (!ctx) throw new Error("could not launch chrome — is xvfb installed?");

  const s = { ctx, pages: new Map(), order: [], titles: new Map(), cdp: new Map(), sse: new Set(), last: 0, active: null, mode };
  CH = s;

  ctx.on("page", p => { if (CH === s) chRegister(p).catch(() => {}); });
  ctx.on("close", () => { if (CH === s){ CH = null; chBroadcast({ t: "dead", why: "closed" }); } });

  const existing = ctx.pages();
  for (const p of existing) await chRegister(p);
  if (!existing.length) await chNewTab("about:blank");

  vd("chrome-start", { mode, view: VIEW_W + "x" + VIEW_H, ua, display: process.env.DISPLAY || "" });
  log("chrome up", mode, ver, process.env.DISPLAY || "no-display");
  return s;
}

async function chromeAct(s, b){
  const page = activePage(s);
  if (!page) return { error: "no active tab" };
  const kind = b.kind;
  const x = Number(b.x) || 0, y = Number(b.y) || 0;
  if (kind === "click") await page.mouse.click(x, y);
  else if (kind === "dblclick") await page.mouse.dblclick(x, y);
  else if (kind === "move") await page.mouse.move(x, y);
  else if (kind === "type") await page.keyboard.type(String(b.text || ""), { delay: 10 });
  else if (kind === "key") await page.keyboard.press(String(b.key || "Enter"));
  else if (kind === "wheel"){ await page.mouse.move(x, y); await page.mouse.wheel(Number(b.dx) || 0, Number(b.dy) || 0); }
  else if (kind === "back") await page.goBack({ timeout: 20000 }).catch(() => {});
  else if (kind === "forward") await page.goForward({ timeout: 20000 }).catch(() => {});
  else if (kind === "reload") await page.reload({ timeout: 30000 }).catch(() => {});
  else if (kind === "top") await page.evaluate(() => scrollTo(0, 0)).catch(() => {});
  else if (kind === "end") await page.evaluate(() => scrollTo(0, document.body.scrollHeight)).catch(() => {});
  else if (kind === "zoom") await page.evaluate(z => { document.body.style.zoom = z; }, Number(b.zoom) || 1).catch(() => {});
  else return { error: "unknown action " + kind };
  return {};
}

async function chromeDownloadFrom(b, res){
  const s = CH;
  if (!s) return json(res, 409, { error: "no browser running" });
  const target = absUrl(b.url);
  const rec = { id: nid(), name: safeName(b.name || decodeURIComponent((target.split("/").pop() || "").split("?")[0]) || "file"), url: target, ts: Date.now(), state: "saving", bytes: 0 };
  dlPush(rec);
  chBroadcast({ t: "dl", rec });
  try{
    const r = await s.ctx.request.get(target, { timeout: 90000, headers: { referer: (activePage(s)?.url()) || "" } });
    if (!r.ok()) throw new Error("HTTP " + r.status());
    const buf = await r.body();
    fs.writeFileSync(dlPath(rec), buf);
    rec.bytes = buf.length; rec.state = "ready";
  }catch(e){ rec.state = "failed"; rec.error = e.message; }
  saveDlIndex();
  chBroadcast({ t: "dl", rec });
  return json(res, rec.state === "ready" ? 200 : 502, { rec });
}

/* ---------- router ---------- */
const server = http.createServer(async (req, res) => {
  try{
    const here = new URL(req.url, "http://x");
    const p = here.pathname;
    if (p === "/health") return send(res, 200, "text/plain", "ok");

    if (p === "/api/pad"){
      if (req.method === "GET"){
        let blob = null;
        try{ blob = fs.readFileSync(PAD_FILE, "utf8"); }catch{}
        return json(res, 200, { blob, rev: padRev(), file: path.basename(PAD_FILE) });
      }
      if (req.method === "POST" || req.method === "PUT"){
        const b = await readJson(req).catch(() => ({}));
        if (typeof b.blob !== "string" || !b.blob) return json(res, 400, { error: "blob required" });
        if (b.blob.length > 8e6) return json(res, 413, { error: "blob too large" });
        const cur = padRev();
        if (b.baseRev && cur !== "0:0" && b.baseRev !== cur) return json(res, 409, { error: "stale", rev: cur });
        const tmp = PAD_FILE + ".tmp";
        try{ fs.writeFileSync(tmp, b.blob); fs.renameSync(tmp, PAD_FILE); }
        catch(e){ return json(res, 500, { error: e.message }); }
        vd("pad-write", { bytes: b.blob.length, forced: !b.baseRev });
        return json(res, 200, { rev: padRev() });
      }
      if (req.method === "DELETE"){ try{ fs.unlinkSync(PAD_FILE); }catch{} return json(res, 200, { ok: true }); }
      return json(res, 405, { error: "method not allowed" });
    }

    if (p.startsWith("/api/chrome/")){
      if (p === "/api/chrome/state" && req.method === "GET"){
        return json(res, 200, { running: !!CH, mode: CH ? CH.mode : "", display: process.env.DISPLAY || "", displayReady, meta: await chMeta(), tabs: chTabs(), active: CH ? CH.active : null, downloads: dlIndex.slice(0, 60), view: { w: VIEW_W, h: VIEW_H }, dir: DL_DIR });
      }
      if (p === "/api/chrome/start" && req.method === "POST"){
        try{ await chStart(); }
        catch(e){ return json(res, 500, { error: e.message }); }
        return json(res, 200, { ok: true, meta: await chMeta() });
      }
      if (p === "/api/chrome/stream" && req.method === "GET"){
        const s = CH;
        if (!s) return json(res, 409, { error: "no browser running" });
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          "connection": "keep-alive",
          "x-accel-buffering": "no"
        });
        res.write("retry: 1500\n\n");
        s.sse.add(res);
        const hello = await chMeta();
        try {
          res.write("data: " + JSON.stringify({ t: "meta", ...hello }) + "\n\n");
          res.write("data: " + JSON.stringify({ t: "tabs", tabs: chTabs(), active: s.active }) + "\n\n");
        } catch {}
        const ka = setInterval(() => { try { res.write(": ka\n\n"); } catch {} }, 15000);
        req.on("close", () => { clearInterval(ka); s.sse.delete(res); });
        return;
      }
      if (p === "/api/chrome/open" && req.method === "POST"){
        const b = await readJson(req).catch(() => ({}));
        let s;
        try{ s = await chStart(); }catch(e){ return json(res, 500, { error: e.message }); }
        const page = activePage(s) || await chNewTab("about:blank");
        const target = absUrl(b.url);
        vd("chrome-open", { url: target });
        try{ await page.goto(target, { waitUntil: "domcontentloaded", timeout: 45000 }); }
        catch(e){ log("chrome goto", e.message); }
        return json(res, 200, { meta: await chMeta() });
      }
      if (p === "/api/chrome/tab" && req.method === "POST"){
        if (!CH) return json(res, 409, { error: "no browser running" });
        const b = await readJson(req).catch(() => ({}));
        try{
          if (b.kind === "new") await chNewTab(b.url);
          else if (b.kind === "activate") await chActivate(CH, b.id);
          else if (b.kind === "close"){
            const pg = CH.pages.get(b.id);
            if (pg) await pg.close().catch(() => {});
          } else return json(res, 400, { error: "bad kind" });
        }catch(e){ return json(res, 500, { error: e.message }); }
        return json(res, 200, { tabs: chTabs(), active: CH ? CH.active : null });
      }
      if (p === "/api/chrome/act" && req.method === "POST"){
        if (!CH) return json(res, 409, { error: "no browser running" });
        const b = await readJson(req).catch(() => ({}));
        try{ await chromeAct(CH, b); }catch(e){ return json(res, 500, { error: e.message }); }
        return json(res, 200, { meta: await chMeta() });
      }
      if (p === "/api/chrome/cookies" && req.method === "POST"){
        if (!CH) return json(res, 409, { error: "no browser running" });
        const b = await readJson(req).catch(() => ({}));
        const list = Array.isArray(b.cookies) ? b.cookies : [];
        if (!list.length) return json(res, 400, { error: "no cookies" });
        const jar = [];
        for (const c of list){
          if (!c || !c.name) continue;
          for (const domain of [".mail.ru", ".my.mail.ru"]) jar.push({ name: c.name, value: String(c.value || ""), domain, path: "/" });
        }
        try{ await CH.ctx.addCookies(jar); }catch(e){ return json(res, 500, { error: e.message }); }
        vd("chrome-cookies", { n: jar.length });
        return json(res, 200, { added: jar.length });
      }
      if (p === "/api/chrome/save" && req.method === "POST"){
        if (!CH) return json(res, 409, { error: "no browser running" });
        const page = activePage(CH);
        if (!page) return json(res, 409, { error: "no active tab" });
        const rec = { id: nid(), name: safeName("page-" + Date.now()) + ".html", url: page.url(), ts: Date.now(), state: "saving", bytes: 0 };
        dlPush(rec);
        chBroadcast({ t: "dl", rec });
        try{
          fs.writeFileSync(dlPath(rec), await page.content());
          rec.bytes = fs.statSync(dlPath(rec)).size;
          rec.state = "ready";
        }catch(e){ rec.state = "failed"; rec.error = e.message; }
        saveDlIndex();
        chBroadcast({ t: "dl", rec });
        return json(res, 200, { rec });
      }
      if (p === "/api/chrome/fetchdl" && req.method === "POST"){
        const b = await readJson(req).catch(() => ({}));
        return await chromeDownloadFrom(b, res);
      }
      if (p === "/api/chrome/clear" && req.method === "POST"){
        for (const r of dlIndex){ try{ fs.unlinkSync(dlPath(r)); }catch{} }
        dlIndex = [];
        saveDlIndex();
        return json(res, 200, { ok: true });
      }
      if (p.startsWith("/api/chrome/dl/") && p.endsWith("/delete") && req.method === "POST"){
        const id = decodeURIComponent(p.slice("/api/chrome/dl/".length, -"/delete".length));
        return json(res, dlDrop(id) ? 200 : 404, { ok: true });
      }
      if (p.startsWith("/api/chrome/dl/") && req.method === "GET"){
        const id = decodeURIComponent(p.slice("/api/chrome/dl/".length));
        const rec = dlIndex.find(d => d.id === id);
        const file = rec ? dlPath(rec) : null;
        if (!rec || !fs.existsSync(file)) return send(res, 404, "text/plain", "not found");
        const size = fs.statSync(file).size;
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": size,
          "content-disposition": 'attachment; filename="' + rec.name.replace(/"/g, "") + '"',
          "cache-control": "no-store"
        });
        fs.createReadStream(file).pipe(res);
        return;
      }
      if (p === "/api/chrome/close" && req.method === "POST"){
        const s = CH;
        CH = null;
        if (s){ try{ await s.ctx.close(); }catch{} }
        chBroadcast({ t: "dead", why: "closed" });
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: "no such chrome route" });
    }

    if (p.startsWith("/api/venice/")){
      if (p === "/api/venice/version") return json(res, 200, { build: SERVER_BUILD, pid: process.pid, up: Math.round(process.uptime()) });
      if (p === "/api/venice/diag" && req.method === "GET") return json(res, 200, { config: vconfig(), events: inv, console: con, provision: provisionLog });
      if (p === "/api/venice/inspect" && req.method === "GET"){
        try{ return json(res, 200, { pages: await inspectPage() }); }
        catch(e){ return json(res, 500, { error: e.message }); }
      }
      if (p === "/api/venice/accounts" && req.method === "GET"){
        return json(res, 200, { accounts: vault.map(publicView), limit: VENICE_DAILY, provisioning, lastError: lastProvisionError, cooled: Date.now() < provisionCooldown });
      }
      if (p === "/api/venice/accounts" && req.method === "POST"){
        const b = await readJson(req).catch(() => ({}));
        if (!b.cookie || b.cookie.length < 20) return json(res, 400, { error: "cookie required" });
        const a = {
          id: nid(), label: b.label || ("manual-" + nid()), kind: b.kind || "manual",
          cookie: b.cookie.trim(), created: Date.now(), lastUsed: 0,
          sentToday: 0, dayStart: Date.now(), dead: false, exhausted: false
        };
        vault.push(a); saveVault();
        vd("account-added", { id: a.id, len: a.cookie.length });
        return json(res, 200, { account: publicView(a) });
      }
      if (p.startsWith("/api/venice/accounts/") && req.method === "DELETE"){
        const id = decodeURIComponent(p.slice("/api/venice/accounts/".length));
        const before = vault.length;
        vault = vault.filter(a => a.id !== id);
        saveVault();
        vd("account-deleted", { id, ok: before !== vault.length });
        return json(res, before === vault.length ? 404 : 200, { ok: before !== vault.length });
      }
      if (p === "/api/venice/provision" && req.method === "POST"){
        const b = await readJson(req).catch(() => ({}));
        const started = provision(b.want || 1);
        vd("provision-request", { want: b.want || 1, started, provisioning });
        return json(res, 200, { started, cooled: Date.now() < provisionCooldown, lastError: lastProvisionError });
      }
      if (p === "/api/venice/chat" && req.method === "POST") return await veniceChat(req, res);
      return json(res, 404, { error: "no such venice route" });
    }

    if (p === "/fetch" || (p === "/" && here.searchParams.has("url"))){
      const target = here.searchParams.get("url");
      if (!target) return send(res, 400, "text/plain", "missing url");
      return proxy(target, req.headers["x-mr-cookie"] || "", res);
    }

    const rel = p === "/" ? "index.html" : p.replace(/^\/+/, "");
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT)) return send(res, 403, "text/plain", "forbidden");
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, "text/plain", "not found");
      const ext = path.extname(file).toLowerCase();
      const type = ext === ".html" ? "text/html; charset=utf-8"
        : ext === ".js" ? "text/javascript; charset=utf-8"
        : ext === ".css" ? "text/css; charset=utf-8"
        : "application/octet-stream";
      send(res, 200, type, data);
    });
  }catch(e){ log("handler threw", e.message); send(res, 500, "text/plain", "handler error"); }
});

server.on("clientError", (err, socket) => { if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); });
server.on("error", e => log("server error", e.message));
server.listen(PORT, () => console.log("on " + PORT + " build " + SERVER_BUILD));
