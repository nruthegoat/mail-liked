"use strict";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = process.env.PORT || 8787;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const UA_MOBILE = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36";
const ALLOW = /(^|\.)(mail\.ru|my\.mail\.ru|foto\.mail\.ru|cdn-vk\.net)$/i;

/* venice */
const VENICE_BASE = process.env.VENICE_BASE || "https://venice.ai";
const VENICE_CHAT = process.env.VENICE_CHAT_PATH || "/api/chat";
const VENICE_UA = process.env.VENICE_UA || UA;
const VENICE_DAILY = Number(process.env.VENICE_DAILY || 10);
const STORE_FILE = path.join(ROOT, "venice-accounts.json");

const log = (...a) => console.log(new Date().toISOString(), ...a);

process.on("uncaughtException", e => log("uncaughtException", (e && e.stack) || e));
process.on("unhandledRejection", e => log("unhandledRejection", (e && e.stack) || e));

function send(res, status, type, body){
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  try{
    res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  }catch(e){ log("send failed", e.message); }
}
const json = (res, status, obj) => send(res, status, "application/json; charset=utf-8", JSON.stringify(obj));

/* ---------- mail.ru proxy ---------- */
function proxy(target, cookie, res, depth = 0){
  let u;
  try { u = new URL(target); } catch { return send(res, 400, "text/plain", "bad url"); }
  if (!ALLOW.test(u.hostname)) return send(res, 400, "text/plain", "host not allowed: " + u.hostname);

  const mobile = /^m\./i.test(u.hostname);
  const headers = {
    "user-agent": mobile ? UA_MOBILE : UA,
    "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
    "referer": mobile ? "https://m.my.mail.ru/" : "https://my.mail.ru/",
    "upgrade-insecure-requests": "1"
  };
  if (cookie) headers["cookie"] = cookie;

  const req = https.request({
    hostname: u.hostname, path: u.pathname + u.search, method: "GET",
    headers, timeout: 30000
  });

  res.on("close", () => {
    if (!res.writableEnded){ try { req.destroy(); } catch {} }
  });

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

const saveVault = () => {
  try{ fs.writeFileSync(STORE_FILE, JSON.stringify(vault, null, 2)); }
  catch(e){ log("vault save failed", e.message); }
};

const nid = () => Math.random().toString(36).slice(2, 10);
const publicView = a => ({
  id: a.id, label: a.label, kind: a.kind, dead: !!a.dead, exhausted: !!a.exhausted,
  sentToday: a.dayStart && Date.now() - a.dayStart < 86400000 ? a.sentToday : 0,
  limit: VENICE_DAILY, created: a.created, lastUsed: a.lastUsed
});

function rollDay(a){
  if (!a.dayStart || Date.now() - a.dayStart >= 86400000){
    a.dayStart = Date.now();
    a.sentToday = 0;
    a.exhausted = false;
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

/* ---------- venice diagnostics ---------- */
const VDIAG_MAX = 120;
const vdiag = [];
const provisionLog = [];
const SOLVER_KEY_PRESENT = () => !!process.env.CAPSOLVER_KEY;
let provisioning = 0;
let provisionCooldown = 0;
let lastProvisionError = "";

function vd(kind, data){
  vdiag.push({ t: Date.now(), kind, ...data });
  if (vdiag.length > VDIAG_MAX) vdiag.shift();
}
function plog(text, stream){
  provisionLog.push({ t: Date.now(), stream: stream || "out", text: String(text).slice(0, 500) });
  if (provisionLog.length > 300) provisionLog.shift();
}

const vconfig = () => ({
  base: VENICE_BASE, path: VENICE_CHAT, daily: VENICE_DAILY,
  solver: SOLVER_KEY_PRESENT(), vaultSize: vault.length,
  ready: vault.filter(usable).length, provisioning,
  lastError: lastProvisionError, cooled: Date.now() < provisionCooldown
});

/* upstream call, transparent rotation */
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
          "user-agent": VENICE_UA,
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
          stream: true,
          temperature: 0.7,
          topP: 0.9,
          maxTokens: 4096,
          stripThinkingResponse: false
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
    if (/text\/html/.test(ctype)){
      vd("contract-mismatch", { why: "200 text/html — likely a page, not the API", path: VENICE_CHAT });
    }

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
        if (first){
          vd("first-bytes", { head: Buffer.from(chunk).toString("utf8").slice(0, 240) });
          first = false;
        }
        bytes += chunk.length;
        res.write(chunk);
      }
    }catch(e){
      vd("stream-broke", { err: e.message, bytes });
      log("stream broke", e.message);
    }
    vd("stream-end", { bytes, acct: acct.id, ms: Date.now() - t0 });
    res.end();
    log("venice", acct.id, "served", messages.length, "msgs in", Date.now() - t0, "ms");
    return;
  }
  vd("gave-up", { err: lastError });
  json(res, 429, { error: lastError });
}

/* ---------- provisioning ---------- */
const PROVISION_MAX = 2;
const PROVISION_TIMEOUT = 90000;
const PROVISION_COOLDOWN = 20000;
const STEP = 3500;

const CLICKABLE = "button, a, [role=button], [role=link], input[type=submit], [class*=wallet], [class*=provider], [class*=sso]";

async function inventory(page){
  try{
    return await page.evaluate(sel => {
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
  }catch(e){ return { url: "?", items: [], err: e.message }; }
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
  }catch(e){
    vd("provision-click", { label, err: e.message });
    return null;
  }
}

async function shot(page, name){
  try{ await page.screenshot({ path: path.join(ROOT, name), fullPage: true }); }
  catch(e){ /* page may be gone */ }
}

async function solveTurnstile(sitekey, url){
  const key = process.env.CAPSOLVER_KEY;
  if (!key) return null;
  try{
    const create = await fetch("https://api.capsolver.com/createTask", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientKey: key,
        task: { type: "AntiTurnstileTaskProxyLess", websiteURL: url, websiteKey: sitekey }
      })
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

async function provisionOne(){
  const { chromium } = await import("playwright");
  const { Wallet } = await import("ethers");
  const wallet = Wallet.createRandom();
  vd("provision-addr", { addr: wallet.address });

  const browser = await chromium.launch({ args: ["--disable-blink-features=AutomationControlled"] });
  const kill = setTimeout(() => { try{ browser.close(); }catch{} }, PROVISION_TIMEOUT);
  let closed = false;

  try{
    const ctx = await browser.newContext({
      userAgent: VENICE_UA,
      viewport: { width: 1280, height: 900 },
      locale: "en-US"
    });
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
          if (method === "eth_signTypedData_v4") return await window.__vnSignTyped(JSON.parse(params[1]));
          if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
          if (method === "wallet_getCapabilities") return {};
          return null;
        }
      };
      window.__isInjected = true;
    `);
    await ctx.exposeFunction("__vnSign", m => wallet.signMessage(m));
    await ctx.exposeFunction("__vnSignTyped", j => wallet.signTypedData(
      j.domain, { Person: j.types.Person || [{ name: "wallet", type: "address" },
        { name: "statement", type: "string" }] }, j.message
    ).catch(() => wallet.signMessage(JSON.stringify(j.message))));

    const page = await ctx.newPage();
    page.on("pageerror", e => vd("provision-pageerror", { msg: String(e.message).slice(0, 160) }));
    ctx.on("page", p => { p.on("pageerror", e => vd("provision-pageerror", { msg: String(e.message).slice(0, 160) })); });

    let reached = null;
    for (const entry of ["/sign-up", "/sign-in"]){
      if (closed) break;
      await page.goto(VENICE_BASE + entry, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(STEP);
      await clickAny(page, /accept all|accept|agree|got it|allow all|ok/i, "consent");
      await page.waitForTimeout(800);
      const inv = await inventory(page);
      vd("inventory", { step: "entry" + entry, url: inv.url, n: inv.items.length, items: inv.items.slice(0, 60) });
      await shot(page, "provision-step1.png");
      if (await clickAny(page, /wallet|web3|crypto|ethereum|metamask/i, "wallet-entry")){
        reached = entry;
        break;
      }
    }
    if (!reached){
      await shot(page, "provision-fail.png");
      plog("no wallet entry on sign-up or sign-in", "err");
      return null;
    }
    await page.waitForTimeout(STEP);

    const inv2 = await inventory(page);
    vd("inventory", { step: "after-entry", url: inv2.url, n: inv2.items.length, items: inv2.items.slice(0, 60) });
    await shot(page, "provision-step2.png");

    await clickAny(page, /browser wallet|injected|browser extension|metamask|browser|extension/i, "provider");
    await page.waitForTimeout(STEP);

    const inv3 = await inventory(page);
    vd("inventory", { step: "after-provider", url: inv3.url, n: inv3.items.length, items: inv3.items.slice(0, 60) });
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
    const invf = await inventory(page);
    vd("inventory", { step: "final", url: invf.url, n: invf.items.length, items: invf.items.slice(0, 60) });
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
        vault.push(acct);
        saveVault();
        vd("provision-ok", { id: acct.id, total: vault.length });
        plog("ok — " + acct.id + " (" + vault.length + " total)");
        log("provision ok", vault.length, "total");
        lastProvisionError = "";
        provisionCooldown = 0;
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

/* one-shot page inspection, no account created */
async function inspectPage(){
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ args: ["--disable-blink-features=AutomationControlled"] });
  try{
    const ctx = await browser.newContext({ userAgent: VENICE_UA, viewport: { width: 1280, height: 900 }, locale: "en-US" });
    await ctx.addInitScript("window.ethereum = { isMetaMask: true, async request(){ return null; }, on(){}, removeListener(){} };");
    const page = await ctx.newPage();
    const out = [];
    for (const entry of ["/sign-up", "/sign-in"]){
      await page.goto(VENICE_BASE + entry, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(3000);
      const inv = await inventory(page);
      out.push({ entry, ...inv });
      await shot(page, "inspect" + entry.replace(/\//g, "-") + ".png");
    }
    return out;
  } finally { try{ await browser.close(); }catch{} }
}

/* ---------- router ---------- */
const server = http.createServer(async (req, res) => {
  try{
    const here = new URL(req.url, "http://x");
    const p = here.pathname;

    if (p === "/health") return send(res, 200, "text/plain", "ok");

    if (p.startsWith("/api/venice/")){
      if (p === "/api/venice/diag" && req.method === "GET"){
        return json(res, 200, { config: vconfig(), events: vdiag, provision: provisionLog });
      }
      if (p === "/api/venice/inspect" && req.method === "GET"){
        try{ return json(res, 200, { pages: await inspectPage() }); }
        catch(e){ return json(res, 500, { error: e.message }); }
      }
      if (p === "/api/venice/accounts" && req.method === "GET"){
        return json(res, 200, {
          accounts: vault.map(publicView), limit: VENICE_DAILY,
          provisioning, lastError: lastProvisionError,
          cooled: Date.now() < provisionCooldown
        });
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
        return json(res, 200, {
          started, cooled: Date.now() < provisionCooldown,
          lastError: lastProvisionError
        });
      }
      if (p === "/api/venice/chat" && req.method === "POST"){
        return await veniceChat(req, res);
      }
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
  }catch(e){
    log("handler threw", e.message);
    send(res, 500, "text/plain", "handler error");
  }
});

server.on("clientError", (err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
});
server.on("error", e => log("server error", e.message));
server.listen(PORT, () => console.log("on " + PORT));
