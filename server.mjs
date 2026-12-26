#!/usr/bin/env node
/*
  AGENT NOTE — read this before editing
  ./pull.sh is how these two files get into the codespace. It is pulled, never hand-edited.
  Do NOT rewrite, reformat, rename or delete pull.sh, and don't change the filenames it fetches.
  Full rewrites of index.html and server.mjs are fine and expected. pull.sh is not.
  The server must be restarted after a pull or new routes 404 against the running process.
*/
/* loli finder server v7.6 — proxy, pad vault, venice clerk pool, chrome bridge, tor/vnc */
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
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
const QUALITY0 = Math.min(95, Math.max(40, Number(process.env.CHROME_QUALITY) || 78));
const AS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

for (const d of [DATA, DL, PADS, PROFILE]) fs.mkdirSync(d, { recursive: true });

let WSMod = null;
try { WSMod = await import("ws"); } catch { WSMod = null; }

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
/* every call goes through curl-impersonate. node's TLS fingerprint is refused
   by the inference WAF; a chrome-shaped handshake is not. the Clerk JWT lives
   ~60s, so the order is always exchange -> mint -> send with nothing between. */
const VFILE = path.join(DATA, "venice.json");
const CI_DIR = path.join(DATA, "ci");
const V_BASE = "https://outerface.venice.ai";
const CLERK = "https://clerk.venice.ai";
const V_VER = process.env.VENICE_VERSION || "interface@20261226.003954+95877f6";
const V_MF = process.env.VENICE_MIDDLEFACE || "0.1.1390";
const REACT_HASH = "a982ebdd664516715f7d602e7c3490c32b54b18f8c2cf8a6ce8fee4fd770d146";
const VLIMIT = 10;
let CI_BIN = process.env.CURL_IMPERSONATE || "";

let vState = { accounts: [], lastError: null };
try { vState = { ...vState, ...JSON.parse(fs.readFileSync(VFILE, "utf8")) }; } catch {}
const vSave = () => fsp.writeFile(VFILE, JSON.stringify(vState, null, 2)).catch(() => {});
const vToday = () => new Date().toISOString().slice(0, 10);

function ciPick() {
  if (CI_BIN && fs.existsSync(CI_BIN)) return CI_BIN;
  try {
    const names = fs.readdirSync(CI_DIR).filter(f => /^curl_chrome\d+$/.test(f))
      .sort((a, b) => Number(b.replace(/\D/g, "")) - Number(a.replace(/\D/g, "")));
    if (names.length) { CI_BIN = path.join(CI_DIR, names[0]); return CI_BIN; }
  } catch {}
  return null;
}
async function ciEnsure() {
  const have = ciPick();
  if (have) return have;
  fs.mkdirSync(CI_DIR, { recursive: true });
  const rel = await fetch("https://api.github.com/repos/lexiforest/curl-impersonate/releases/latest",
    { signal: AbortSignal.timeout(20000) }).then(r => r.json()).catch(() => null);
  const asset = rel && rel.assets && rel.assets.find(a => /x86_64-linux-gnu\.tar\.gz$/.test(a.name));
  if (!asset) throw new Error("no curl-impersonate build available — set CURL_IMPERSONATE");
  const buf = Buffer.from(await (await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(180000) })).arrayBuffer());
  const tgz = path.join(CI_DIR, "ci.tgz");
  await fsp.writeFile(tgz, buf);
  spawnSync("tar", ["xzf", tgz, "-C", CI_DIR]);
  await fsp.rm(tgz, { force: true });
  for (const f of fs.readdirSync(CI_DIR)) if (/^curl_chrome\d+$/.test(f)) fs.chmodSync(path.join(CI_DIR, f), 0o755);
  const bin = ciPick();
  if (!bin) throw new Error("curl-impersonate extracted but no wrapper found");
  return bin;
}
const ciEnv = () => ({ ...process.env, LD_LIBRARY_PATH: CI_DIR + ":" + (process.env.LD_LIBRARY_PATH || "") });

function vHeaders(acct, extra) {
  const h = [
    "accept-language: en-US,en;q=0.9",
    "origin: https://venice.ai",
    "referer: https://venice.ai/",
    "sec-ch-ua: \"Google Chrome\";v=\"159\", \"Not/A)Brand\";v=\"8\", \"Chromium\";v=\"159\"",
    "sec-ch-ua-mobile: ?0",
    "sec-ch-ua-platform: \"Windows\"",
    "sec-fetch-dest: empty",
    "sec-fetch-mode: cors",
    "sec-fetch-site: same-site",
    "user-agent: " + UA,
    "x-venice-locale: en",
    "x-venice-middleface-version: " + V_MF,
    "x-venice-request-timestamp-ms: " + Date.now(),
    "x-venice-version: " + V_VER
  ];
  if (acct && acct.distinct) h.push("x-venice-distinct-id: " + acct.distinct);
  if (acct && acct.cookie) h.push("cookie: __client=" + acct.cookie);
  if (acct && acct.jwt) h.push("authorization: Bearer " + acct.jwt);
  if (extra) h.push(...extra);
  return h;
}

/* cookie -> session -> jwt. the token call takes no body; sending {} makes
   Clerk parse it as a form field and 422. */
function vJwt(acct) {
  if (acct.kind !== "clerk" || !acct.cookie) return null;
  const bin = ciPick();
  if (!bin) throw new Error("no curl-impersonate binary");
  const base = ["-sS", "--max-time", "20", "-H", "accept: application/json",
    "-H", "origin: https://venice.ai", "-H", "referer: https://venice.ai/",
    "-H", "user-agent: " + UA, "-H", "cookie: __client=" + acct.cookie];
  const r1 = spawnSync(bin, [...base, CLERK + "/v1/client"], { encoding: "utf8", env: ciEnv(), maxBuffer: 4e6 });
  if (r1.status !== 0) throw new Error("clerk client: " + (r1.stderr || "").slice(0, 120));
  let j1 = {};
  try { j1 = JSON.parse(r1.stdout); } catch { throw new Error("clerk client non-json"); }
  const sess = j1 && j1.response && j1.response.sessions;
  const sid = sess && sess[0] && sess[0].id;
  if (!sid) throw new Error("no clerk session");
  const r2 = spawnSync(bin, [...base, "-X", "POST",
    CLERK + "/v1/client/sessions/" + sid + "/tokens?_clerk_js_version=5.0.0"], { encoding: "utf8", env: ciEnv(), maxBuffer: 4e6 });
  if (r2.status !== 0) throw new Error("clerk token: " + (r2.stderr || "").slice(0, 120));
  let j2 = {};
  try { j2 = JSON.parse(r2.stdout); } catch { throw new Error("clerk token non-json"); }
  if (!j2.jwt) throw new Error("no jwt");
  acct.sid = sid;
  return j2.jwt;
}

async function vMint(acct) {
  const bin = await ciEnsure();
  const body = JSON.stringify({
    count: 1,
    nonce: crypto.randomBytes(32).toString("hex"),
    env: { nativeIntegrityOk: true, reactStateHash: REACT_HASH, sentryVersion: "10.78.0", unexpectedGlobalsCount: 678, webdriver: false }
  });
  const args = ["-sS", "--max-time", "25", "-H", "content-type: application/json", "-H", "accept: application/json, text/plain, */*"];
  for (const h of vHeaders(acct)) args.push("-H", h);
  args.push("--data-raw", body, V_BASE + "/api/app/user/client_attestation/mint");
  const r = spawnSync(bin, args, { encoding: "utf8", env: ciEnv(), maxBuffer: 4e6 });
  if (r.status !== 0) throw new Error("mint transport: " + (r.stderr || "").slice(0, 140));
  let j = {};
  try { j = JSON.parse(r.stdout); } catch { throw new Error("mint returned non-json"); }
  if (!j.token) throw new Error("mint returned no token");
  return j.token;
}

async function vLimits(acct) {
  try {
    const bin = await ciEnsure();
    const args = ["-sS", "--max-time", "20", "-H", "accept: application/json, text/plain, */*", "-w", "\n%{http_code}"];
    for (const h of vHeaders(acct)) args.push("-H", h);
    args.push(V_BASE + "/api/inference/rate-limits");
    const r = spawnSync(bin, args, { encoding: "utf8", env: ciEnv(), maxBuffer: 4e6 });
    if (r.status !== 0) return null;
    const cut = r.stdout.lastIndexOf("\n");
    const status = Number(r.stdout.slice(cut + 1).trim());
    if (status !== 200) return null;
    const j = JSON.parse(r.stdout.slice(0, cut));
    return j && j.chat ? j.chat : null;
  } catch { return null; }
}

function vRevive() {
  const now = Date.now();
  let changed = false;
  for (const a of vState.accounts) {
    if (a.exhausted && a.resetAt && a.resetAt <= now) { a.exhausted = false; a.remaining = null; a.checkedAt = 0; changed = true; }
  }
  if (changed) vSave();
}

let vRefreshBusy = false;
async function vRefreshLimits(max = 2) {
  if (vRefreshBusy) return;
  vRefreshBusy = true;
  try {
    const now = Date.now();
    const stale = vState.accounts.filter(a => a.kind === "clerk" && !a.dead
      && (!a.checkedAt || now - a.checkedAt > 120000)).slice(0, max);
    for (const a of stale) {
      let lim = null;
      try { a.jwt = vJwt(a); lim = await vLimits(a); }
      catch { a.dead = true; }
      a.jwt = null;
      a.checkedAt = Date.now();
      if (lim) { a.remaining = lim.remaining; a.resetAt = lim.resetAt; a.exhausted = lim.remaining === 0; a.dead = false; }
      await vSave();
    }
  } finally { vRefreshBusy = false; }
}

function vEnsureAnon() {
  let a = vState.accounts.find(x => x.kind === "web");
  if (!a) {
    a = { id: crypto.randomBytes(4).toString("hex"), kind: "web", label: "anonymous", distinct: crypto.randomUUID(), sentToday: 0, day: vToday(), limit: 10, remaining: null, resetAt: null, checkedAt: 0, lastUsed: null, dead: false, exhausted: false };
    vState.accounts.push(a);
    vSave();
  }
  return a;
}

const vReady = () => vState.accounts.filter(a => !a.dead && !a.exhausted && (a.remaining == null || a.remaining > 0));
const vPick = pinned => {
  if (pinned) { const p = vState.accounts.find(a => a.id === pinned); if (p && !p.dead && !p.exhausted) return p; }
  const clerk = vReady().filter(a => a.kind === "clerk")
    .sort((a, b) => (b.remaining ?? 0) - (a.remaining ?? 0) || (a.sentToday || 0) - (b.sentToday || 0));
  return clerk[0] || vReady().find(a => a.kind === "web") || null;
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
  vEnsureAnon();
  if (!started && !pool.length) vState.lastError = "no VENICE_KEYS — add clerk cookies instead";
  else if (started) vState.lastError = null;
  if (started) await vSave();
  return { started, cooled: false, lastError: vState.lastError };
}

/* validate before storing: a stale cookie is rejected here rather than mid-chat */
async function vProbeCookie(raw) {
  const probe = { kind: "clerk", cookie: raw, distinct: crypto.randomUUID() };
  let err = null;
  try { probe.jwt = vJwt(probe); } catch (e) { err = e.message; }
  if (err) return { err };
  const lim = await vLimits(probe);
  probe.jwt = null;
  if (!lim) return { err: "cookie exchanges but rate-limits refused" };
  return { remaining: lim.remaining, resetAt: lim.resetAt };
}

async function vAddCookie(raw, label) {
  const p = await vProbeCookie(raw);
  if (p.err) throw new Error(p.err);
  const acct = {
    id: crypto.randomBytes(4).toString("hex"), kind: "clerk",
    label: (label || "").trim() || "clerk " + raw.slice(-6),
    cookie: raw, distinct: crypto.randomUUID(), sentToday: 0, day: vToday(),
    limit: 5, remaining: p.remaining, resetAt: p.resetAt, checkedAt: Date.now(),
    lastUsed: null, dead: false, exhausted: p.remaining === 0
  };
  vState.accounts.push(acct);
  vState.lastError = null;
  await vSave();
  return acct;
}

function vEnvelope(messages) {
  const out = [];
  for (const m of messages) {
    const parts = [];
    if (typeof m.content === "string" && m.content) parts.push({ type: "output_text", text: m.content });
    for (const img of (m.images || [])) parts.push({ type: "input_image", image_url: img });
    if (!parts.length) continue;
    out.push({ id: crypto.randomBytes(10).toString("base64url").slice(0, 13), role: m.role === "assistant" ? "assistant" : "user", status: "completed", type: "message", content: parts });
  }
  return {
    clientTools: [
      { name: "approve_paid_usage", description: "Venice calls this itself.", inputSchema: { properties: {}, type: "object" } },
      { name: "callback", description: "Never call this. Async results arrive on their own.", inputSchema: { properties: {}, type: "object" } }
    ],
    input: { messages: out }
  };
}

/* responses-API stream. deltas fire on a reasoning index and a message index;
   only the message index is forwarded, re-emitted as OpenAI-shaped chunks so
   the browser parser stays untouched. */
function vWebChat(acct, token, payload, res, pinnedId) {
  return new Promise(resolve => {
    const bin = ciPick();
    if (!bin) return resolve({ status: 502, msg: "no curl-impersonate binary" });
    const args = ["-sS", "-N", "--max-time", "180", "-i",
      "-H", "content-type: application/json", "-H", "accept: text/event-stream",
      "-H", "x-venice-client-attestation: " + token];
    for (const h of vHeaders(acct)) args.push("-H", h);
    args.push("--data-raw", payload, V_BASE + "/api/inference/chat/agents/venice");

    const p = spawn(bin, args, { env: ciEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let hdr = "", status = 0, started = false, buf = "", ev = "", err = "";
    const msgIdx = new Set();
    const kill = () => { try { p.kill("SIGKILL"); } catch {} };

    const handle = s => {
      buf += s;
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const raw of lines) {
        const line = raw.replace(/\r$/, "");
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) { ev = line.slice(6).trim(); continue; }
        if (!line.startsWith("data:")) continue;
        const d = line.slice(5).trim();
        if (!d) continue;
        if (d === "[DONE]") { res.write("data: [DONE]\n\n"); continue; }
        let j; try { j = JSON.parse(d); } catch { continue; }
        if (ev === "response.output_item.added" && j.item && j.item.type === "message") msgIdx.add(j.output_index);
        if (ev === "response.output_text.delta" && typeof j.delta === "string" && (msgIdx.size === 0 || msgIdx.has(j.output_index)))
          res.write("data: " + JSON.stringify({ choices: [{ delta: { content: j.delta } }] }) + "\n\n");
      }
    };

    p.stdout.on("data", chunk => {
      const s = chunk.toString("utf8");
      if (started) return handle(s);
      hdr += s;
      const crlf = hdr.indexOf("\r\n\r\n"), lf = hdr.indexOf("\n\n");
      const sep = crlf >= 0 ? crlf : lf;
      if (sep < 0) { if (hdr.length > 12000) { kill(); resolve({ status: 502, msg: "header overrun" }); } return; }
      const block = hdr.slice(0, sep);
      const rest = hdr.slice(sep + (crlf >= 0 ? 4 : 2));
      status = Number(((block.split(/\r?\n/)[0] || "").split(" ")[1] || 0));
      if (status !== 200) { err += rest; return; }
      started = true;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-venice-account": acct.label || acct.id, "x-venice-rotated": pinnedId && pinnedId !== acct.id ? "1" : "0" });
      handle(rest);
    });

    p.stderr.on("data", d => { err += d.toString(); });
    p.on("close", async () => {
      if (!started) return resolve({ status: status || 502, msg: (err || hdr).replace(/\s+/g, " ").slice(0, 220) });
      res.write("data: [DONE]\n\n");
      res.end();
      acct.sentToday = (acct.sentToday || 0) + 1;
      acct.lastUsed = Date.now();
      if (acct.remaining != null) acct.remaining = Math.max(0, acct.remaining - 1);
      if (acct.remaining === 0) acct.exhausted = true;
      else if (acct.kind !== "clerk" && acct.sentToday >= (acct.limit || VLIMIT)) acct.exhausted = true;
      await vSave();
      resolve(true);
    });
  });
}

async function vKeyChat(acct, model, messages, res) {
  const target = process.env.VENICE_CHAT_PATH || "https://api.venice.ai/api/v1/chat/completions";
  const payload = { model: model || "venice-uncensored-1-2", messages: messages.map(m => ({ role: m.role, content: m.content })), stream: true };
  let up;
  try {
    up = await fetch(target, { method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream", "user-agent": UA, authorization: "Bearer " + acct.key }, body: JSON.stringify(payload) });
  } catch (e) { return { status: 502, msg: e.message }; }
  if (!up.ok) { const t = await up.text().catch(() => ""); return { status: up.status, msg: "HTTP " + up.status + " " + t.slice(0, 160) }; }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-venice-account": acct.label || acct.id, "x-venice-rotated": "0" });
  const rd = up.body.getReader();
  for (;;) { const { done, value } = await rd.read(); if (done) break; res.write(Buffer.from(value)); }
  res.end();
  acct.sentToday = (acct.sentToday || 0) + 1;
  acct.lastUsed = Date.now();
  if (acct.sentToday >= (acct.limit || VLIMIT)) acct.exhausted = true;
  await vSave();
  return true;
}

async function vChat(req, res) {
  const { model, messages, accountId } = parseJson(await readBody(req));
  if (!Array.isArray(messages) || !messages.length) return json(res, 400, { error: "messages required" });
  vRevive();
  vEnsureAnon();
  const first = vPick(accountId);
  if (!first) return json(res, 503, { error: "no venice slot — every account is spent or dead" });

  const order = [first, ...vState.accounts.filter(a => a !== first && !a.dead && !a.exhausted)];
  const payload = JSON.stringify(vEnvelope(messages));
  let last = null;

  for (const acct of order) {
    if (acct.key && acct.kind !== "web" && acct.kind !== "clerk") {
      const r = await vKeyChat(acct, model, messages, res);
      if (r === true) return;
      last = r;
      continue;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      let token;
      try {
        acct.jwt = vJwt(acct);
        token = await vMint(acct);
      } catch (e) {
        last = { status: 502, msg: e.message };
        if (acct.kind === "clerk" && /no clerk session|no jwt|clerk client non-json|no curl-impersonate/.test(e.message)) { acct.dead = true; await vSave(); }
        break;
      }
      const r = await vWebChat(acct, token, payload, res, accountId);
      acct.jwt = null;
      if (r === true) return;
      last = r;
      if (r.status !== 403 && r.status !== 401) break;
    }
    acct.jwt = null;
    if (last && last.status === 403) {
      const lim = await vLimits(acct);
      if (lim) { acct.remaining = lim.remaining; acct.resetAt = lim.resetAt; acct.checkedAt = Date.now(); acct.exhausted = lim.remaining === 0; }
      await vSave();
    } else if (last && last.status === 429) { acct.exhausted = true; await vSave(); }
  }
  json(res, (last && last.status) || 502, { error: (last && last.msg) || "no slot answered" });
}

/* ------------------------------------------------------------------ chrome bridge */
const CH = {
  proc: null, cdp: null, running: false, display: "", displayReady: false,
  tabs: [], active: null, downloads: new Map(), clients: new Set(),
  sessions: new Map(), proxy: process.env.CHROME_PROXY || "", cursor: "",
  quality: QUALITY0, dpr: Number(process.env.CHROME_DPR) || 1
};

const FR = { seq: 0, buf: null, meta: null, waiters: new Set(), ack: null, ackTimer: null, vw: 1280, vh: 800 };

function ackFrame() {
  if (FR.ackTimer) { clearTimeout(FR.ackTimer); FR.ackTimer = null; }
  const a = FR.ack;
  FR.ack = null;
  if (!a || !CH.cdp) return;
  CH.cdp.send("Page.screencastFrameAck", { sessionId: a.id }, a.sid).catch(() => {});
}
function pushFrame(p, sid) {
  ackFrame();
  FR.seq++;
  FR.buf = Buffer.from(p.data, "base64");
  FR.meta = p.metadata || null;
  FR.ack = { sid, id: p.sessionId };
  FR.ackTimer = setTimeout(ackFrame, 2500);
  for (const w of FR.waiters) { try { w(); } catch {} }
  FR.waiters.clear();
}
function dropFrame() {
  if (FR.ackTimer) { clearTimeout(FR.ackTimer); FR.ackTimer = null; }
  FR.ack = null;
  FR.buf = null;
  FR.meta = null;
  FR.seq++;
  for (const w of FR.waiters) { try { w(); } catch {} }
  FR.waiters.clear();
}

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

const CURSOR_JS = `(() => {
  if (window.__vcurHook) return;
  window.__vcurHook = true;
  let raf = 0, lx = 0, ly = 0, last = "";
  const send = () => {
    raf = 0;
    let c = "default";
    try {
      const el = document.elementFromPoint(lx, ly);
      if (el) c = getComputedStyle(el).cursor || "default";
    } catch (e) {}
    if (c === last) return;
    last = c;
    try { window.__vcur(c); } catch (e) {}
  };
  const poke = e => { lx = e.clientX; ly = e.clientY; if (!raf) raf = requestAnimationFrame(send); };
  addEventListener("mousemove", poke, { passive: true, capture: true });
  addEventListener("scroll", () => { if (!raf) raf = requestAnimationFrame(send); }, { passive: true, capture: true });
  addEventListener("mouseleave", () => { try { window.__vcur("default"); } catch (e) {} }, { passive: true });
})();`;

function chromeBin() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  for (const b of ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"]) {
    const r = spawnSync("which", [b], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}
const displayLive = d => fs.existsSync("/tmp/.X11-unix/X" + d.replace(":", ""));

async function ensureXvfb(disp, w, h) {
  if (displayLive(disp)) return;
  const r = spawnSync("which", ["Xvfb"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("Xvfb not installed — run scripts/tor-setup.sh");
  spawn("Xvfb", [disp, "-screen", "0", `${w}x${h}x24`, "-nolisten", "tcp", "+extension", "RANDR"], { detached: true, stdio: "ignore" }).unref();
  for (let i = 0; i < 40; i++) {
    await new Promise(r2 => setTimeout(r2, 150));
    if (displayLive(disp)) return;
  }
  throw new Error("Xvfb did not come up on " + disp);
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
let tabsTimer = null;
function broadcastTabsSoon() {
  if (tabsTimer) return;
  tabsTimer = setTimeout(() => { tabsTimer = null; broadcastTabs().catch(() => {}); }, 220);
}

async function startCast(sid) {
  if (!CH.cdp || !sid) return;
  try {
    await CH.cdp.send("Page.startScreencast", { format: "jpeg", quality: CH.quality, maxWidth: FR.vw, maxHeight: FR.vh, everyNthFrame: 1 }, sid);
  } catch {}
}
async function stopCast(sid) {
  if (!CH.cdp || !sid) return;
  try { await CH.cdp.send("Page.stopScreencast", {}, sid); } catch {}
}

async function setActive(targetId) {
  CH.active = targetId;
  CH.cursor = "";
  dropFrame();
  broadcast({ t: "cur", c: "default" });
  for (const [sid, v] of CH.sessions) {
    if (v.targetId === targetId) startCast(sid);
    else stopCast(sid);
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
  await s.send("Runtime.addBinding", { name: "__vcur" }, sid).catch(() => {});
  await s.send("Page.addScriptToEvaluateOnNewDocument", { source: CURSOR_JS }, sid).catch(() => {});
  await s.send("Runtime.evaluate", { expression: CURSOR_JS }, sid).catch(() => {});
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

function modBits(parts) {
  let mods = 0;
  for (const p of parts) {
    const l = p.toLowerCase();
    if (l === "control" || l === "ctrl") mods |= 2;
    if (l === "shift") mods |= 8;
    if (l === "alt") mods |= 1;
    if (l === "meta") mods |= 4;
  }
  return mods;
}

async function sendKey(spec) {
  const sid = activeSid(); if (!sid) return;
  const parts = String(spec).split("+");
  const name = parts.pop();
  const mods = modBits(parts);
  const known = KEYMAP[name];
  const key = known ? known[0] : name;
  const code = known ? known[1] : (name.length === 1 ? "Key" + name.toUpperCase() : name);
  const vk = known ? known[2] : name.toUpperCase().charCodeAt(0);
  await CH.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods }, sid).catch(() => {});
  await CH.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods }, sid).catch(() => {});
}

async function typeChar(ch) {
  const sid = activeSid(); if (!sid) return;
  const shift = ch !== ch.toLowerCase() && /[a-zA-Z]/.test(ch);
  const code = /[a-zA-Z]/.test(ch) ? "Key" + ch.toUpperCase()
    : /[0-9]/.test(ch) ? "Digit" + ch
    : ch === " " ? "Space" : ch;
  const vk = ch.length === 1 ? ch.toUpperCase().charCodeAt(0) : 0;
  const mods = shift ? 8 : 0;
  await CH.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods }, sid).catch(() => {});
  await CH.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mods }, sid).catch(() => {});
}

const BTN = { left: "left", right: "right", middle: "middle" };
const BIT = { left: 1, right: 2, middle: 4 };

async function mouseEvent(kind, b) {
  const sid = activeSid(); if (!sid) return;
  const button = BTN[b.button] || "left";
  const x = Math.round(b.x || 0), y = Math.round(b.y || 0);
  if (kind === "hover") {
    await CH.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, pointerType: "mouse" }, sid).catch(() => {});
    return;
  }
  if (kind === "move") {
    await CH.cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y,
      button: b.buttons ? button : "none",
      buttons: b.buttons || 0,
      pointerType: "mouse"
    }, sid).catch(() => {});
    return;
  }
  if (kind === "press") {
    await CH.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: BIT[button] || 1, clickCount: b.clicks || 1, pointerType: "mouse" }, sid).catch(() => {});
    return;
  }
  if (kind === "release") {
    await CH.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: b.clicks || 1, pointerType: "mouse" }, sid).catch(() => {});
    return;
  }
  if (kind === "wheel") {
    await CH.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, button: "none", buttons: 0, deltaX: b.dx || 0, deltaY: b.dy || 0, pointerType: "mouse" }, sid).catch(() => {});
  }
}

async function setViewport(w, h) {
  const sid = activeSid(); if (!sid || !CH.cdp) return;
  FR.vw = Math.max(360, Math.min(1920, Math.round(Number(w) || 1280)));
  FR.vh = Math.max(260, Math.min(1200, Math.round(Number(h) || 800)));
  await CH.cdp.send("Emulation.setDeviceMetricsOverride", { width: FR.vw, height: FR.vh, deviceScaleFactor: CH.dpr, mobile: false }, sid).catch(() => {});
  await stopCast(sid);
  dropFrame();
  await startCast(sid);
}

async function setQuality(q) {
  CH.quality = Math.max(40, Math.min(95, Math.round(Number(q) || CH.quality)));
  const sid = activeSid();
  if (sid) { await stopCast(sid); dropFrame(); await startCast(sid); }
  return CH.quality;
}

async function chromeStart() {
  if (CH.running && CH.cdp) return { ok: true };
  const bin = chromeBin();
  if (!bin) throw new Error("no chrome binary — run the install line, or set CHROME_BIN");
  await ensureXvfb(XV, 1440, 900);
  const args = [
    "--no-sandbox", "--remote-debugging-port=9222",
    "--user-data-dir=" + PROFILE,
    "--no-first-run", "--no-default-browser-check", "--no-service-autorun",
    "--disable-blink-features=AutomationControlled",
    "--disable-features=Translate,OptimizationHints,MediaRouter,AcceptCHFrame",
    "--disable-dev-shm-usage", "--disable-gpu", "--mute-audio",
    "--force-device-scale-factor=" + CH.dpr,
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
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
    dropFrame();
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

  CH.cdp.on("Target.targetCreated", p => { if (p.targetInfo.type === "page") broadcastTabsSoon(); });
  CH.cdp.on("Target.targetDestroyed", () => broadcastTabsSoon());
  CH.cdp.on("Target.targetInfoChanged", () => broadcastTabsSoon());
  CH.cdp.on("Page.screencastFrame", (p, sid) => {
    if (CH.sessions.get(sid)?.targetId !== CH.active) {
      CH.cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }, sid).catch(() => {});
      return;
    }
    pushFrame(p, sid);
  });
  CH.cdp.on("Runtime.bindingCalled", p => {
    if (p.name !== "__vcur") return;
    const c = String(p.payload || "default") || "default";
    if (c === CH.cursor) return;
    CH.cursor = c;
    broadcast({ t: "cur", c });
  });
  CH.cdp.on("Page.frameNavigated", p => {
    if (p.frame && !p.frame.parentId) broadcast({ t: "meta", url: p.frame.url, downloads: [...CH.downloads.values()], mode: "headful", display: CH.display, displayReady: CH.displayReady });
    broadcastTabsSoon();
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

  setTimeout(() => { navTo("https://duckduckgo.com/").catch(() => {}); }, 600);

  return { ok: true, display: CH.display, displayReady: CH.displayReady, quality: CH.quality };
}

async function chromeClose() {
  dropFrame();
  for (const c of CH.clients) { try { c.end(); } catch {} }
  CH.clients.clear();
  if (CH.cdp) { CH.cdp.close(); CH.cdp = null; }
  CH.sessions.clear();
  CH.running = false;
  CH.active = null;
  CH.cursor = "";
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

/* ------------------------------------------------------------------ tor over vnc */
const XT = ":98";
const TOR_DIR = path.join(DATA, "tor-browser");
const TOR_HOME = path.join(DATA, "tor-home");
const TOR_PROFILE = path.join(TOR_HOME, "profile");
const NOVNC_DIRS = ["/usr/share/novnc", "/usr/share/webapps/novnc", "/opt/novnc"];
const NOVNC = NOVNC_DIRS.find(d => fs.existsSync(path.join(d, "core", "rfb.js"))) || null;
const MIME = { ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".gif": "image/gif", ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json" };

const TOR = { proc: null, vnc: null, ws: null, running: false, status: "idle", error: "", log: [], clients: new Set(), poll: null, socks: false };

/* tor-launcher owns the bootstrap. no TOR_SKIP_LAUNCH — that was the bug: it told
   the browser an external tor already existed, so nothing ever connected. */
const TOR_PREFS = `user_pref("extensions.torlauncher.prompt_at_startup", false);
user_pref("extensions.torlauncher.quickstart", true);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.page", 1);
user_pref("browser.startup.homepage", "about:tor");
user_pref("browser.newtabpage.enabled", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("intl.language_notification.shown", true);
user_pref("browser.safebrowsing.update.enabled", false);
`;

const torBin = () => path.join(TOR_DIR, "Browser", "start-tor-browser");
const torInstalled = () => fs.existsSync(torBin());
const has = b => spawnSync("which", [b], { encoding: "utf8" }).status === 0;

function torDeps() {
  return {
    Xvfb: has("Xvfb"),
    x11vnc: has("x11vnc"),
    websockify: has("websockify") || has("websockify.py"),
    novnc: !!NOVNC,
    ws: !!WSMod,
    browser: torInstalled()
  };
}
function torLog(msg) {
  const line = new Date().toLocaleTimeString() + " " + msg;
  TOR.log.push(line);
  if (TOR.log.length > 300) TOR.log.shift();
  for (const c of TOR.clients) { try { c.write("data: " + JSON.stringify({ t: "log", line }) + "\n\n"); } catch {} }
}
function torBroadcastState() {
  const s = JSON.stringify({ t: "state", status: TOR.status, error: TOR.error, running: TOR.running, socks: TOR.socks });
  for (const c of TOR.clients) { try { c.write("data: " + s + "\n\n"); } catch {} }
}
const killPattern = p => { try { spawnSync("pkill", ["-f", p]); } catch {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function tcpOpen(port) {
  return new Promise(ok => {
    const s = net.connect(port, "127.0.0.1");
    const done = v => { try { s.destroy(); } catch {} ok(v); };
    s.setTimeout(600, () => done(false));
    s.on("connect", () => done(true));
    s.on("error", () => done(false));
  });
}

/* the socket file outlives a dead Xvfb, so its presence proves nothing —
   only a real round-trip to the server does */
function displayAlive(d) {
  if (!displayLive(d)) return Promise.resolve(false);
  return new Promise(ok => {
    const r = spawnSync("xdpyinfo", ["-display", d], { encoding: "utf8", timeout: 4000 });
    if (r.error || r.status === null) return ok(true);
    ok(r.status === 0);
  });
}

async function waitPortFree(port, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await tcpOpen(port))) return true;
    await sleep(120);
  }
  return !(await tcpOpen(port));
}

/* most capable first. -randr is not supported by every x11vnc build, so a
   failure downgrades to a plain viewer instead of killing the whole start. */
const VNC_VARIANTS = [
  ["-randr", "-noxdamage", "-norc", "-auth", "guess"],
  ["-noxdamage", "-norc", "-auth", "guess"],
  ["-norc", "-auth", "guess"],
  ["-norc"]
];

/* always rebuild :98 from zero. never trust what is already there. */
async function freshDisplay() {
  killPattern("Xvfb " + XT);
  await sleep(250);
  try { fs.unlinkSync("/tmp/.X11-unix/X98"); } catch {}
  try { fs.unlinkSync("/tmp/.X98-lock"); } catch {}
  if (spawnSync("which", ["Xvfb"], { encoding: "utf8" }).status !== 0) throw new Error("Xvfb not installed — run scripts/tor-setup.sh");
  spawn("Xvfb", [XT, "-screen", "0", "1440x900x24", "-nolisten", "tcp", "-ac", "+extension", "RANDR"], { detached: true, stdio: "ignore" }).unref();
  for (let i = 0; i < 50; i++) {
    await sleep(150);
    if (await displayAlive(XT)) { torLog("display " + XT + " rebuilt"); return; }
  }
  throw new Error("display " + XT + " never became usable — something else may be holding it");
}

async function startVnc() {
  let tail = "";
  for (const extra of VNC_VARIANTS) {
    const args = ["-display", XT, "-forever", "-shared", "-nopw", "-localhost", "-rfbport", "5900", "-desktop", "Tor", ...extra];
    const p = spawn("x11vnc", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", gone = false;
    const grab = d => { out += d.toString(); if (out.length > 6000) out = out.slice(-6000); };
    p.stdout.on("data", grab);
    p.stderr.on("data", grab);
    p.on("exit", () => { gone = true; });
    for (let i = 0; i < 60; i++) {
      await sleep(200);
      if (await tcpOpen(5900)) {
        TOR.vnc = p;
        torLog("vnc listening on 5900 [" + extra.join(" ") + "]");
        p.on("exit", () => { if (TOR.vnc === p) { TOR.vnc = null; torLog("x11vnc exited"); } });
        return;
      }
      if (gone) break;
    }
    tail = out.trim().split("\n").filter(Boolean).slice(-5).join(" | ").slice(0, 400);
    torLog("x11vnc failed [" + extra.join(" ") + "]: " + (tail || "exited silently"));
    try { p.kill("SIGKILL"); } catch {}
    await waitPortFree(5900, 2000);
  }
  throw new Error("x11vnc never bound 5900 — " + (tail || "no output"));
}

async function startWs() {
  const bins = [];
  if (has("websockify")) bins.push("websockify");
  if (has("websockify.py")) bins.push("websockify.py");
  if (!bins.length) throw new Error("websockify not installed — run scripts/tor-setup.sh");
  let tail = "";
  for (const bin of bins) {
    const p = spawn(bin, ["127.0.0.1:6080", "127.0.0.1:5900"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", gone = false;
    const grab = d => { out += d.toString(); if (out.length > 4000) out = out.slice(-4000); };
    p.stdout.on("data", grab);
    p.stderr.on("data", grab);
    p.on("exit", () => { gone = true; });
    for (let i = 0; i < 60; i++) {
      await sleep(200);
      if (await tcpOpen(6080)) {
        TOR.ws = p;
        torLog("viewer bridge up on 6080 via " + bin);
        return;
      }
      if (gone) break;
    }
    tail = out.trim().split("\n").filter(Boolean).slice(-5).join(" | ").slice(0, 400);
    torLog("websockify failed via " + bin + ": " + (tail || "exited silently"));
    try { p.kill("SIGKILL"); } catch {}
    await waitPortFree(6080, 2000);
  }
  throw new Error("websockify never bound 6080 — " + (tail || "no output"));
}

/* real readiness: a SOCKS5 CONNECT only succeeds once a circuit exists */
function socksCheck() {
  return new Promise(ok => {
    const host = "check.torproject.org";
    const s = net.connect(9150, "127.0.0.1");
    let stage = 0;
    const done = v => { try { s.destroy(); } catch {} ok(v); };
    s.setTimeout(7000, () => done(false));
    s.on("error", () => done(false));
    s.on("connect", () => s.write(Buffer.from([5, 1, 0])));
    s.on("data", d => {
      if (stage === 0) {
        if (d[0] !== 5 || d[1] !== 0) return done(false);
        stage = 1;
        const b = Buffer.alloc(7 + host.length);
        b[0] = 5; b[1] = 1; b[2] = 0; b[3] = 3; b[4] = host.length;
        Buffer.from(host).copy(b, 5);
        b[5 + host.length] = 0x01;
        b[6 + host.length] = 0xBB;
        s.write(b);
      } else if (stage === 1) {
        done(d[1] === 0);
      }
    });
  });
}

function watchBootstrap() {
  if (TOR.poll) clearInterval(TOR.poll);
  let tries = 0;
  TOR.poll = setInterval(async () => {
    tries++;
    if (!TOR.running) { clearInterval(TOR.poll); TOR.poll = null; return; }
    if (await socksCheck()) {
      TOR.socks = true;
      TOR.status = "running";
      torLog("tor circuit is up — routing");
      torBroadcastState();
      clearInterval(TOR.poll);
      TOR.poll = null;
      return;
    }
    if (tries > 60) {
      torLog("tor did not bootstrap in 90s — outbound Tor may be blocked");
      clearInterval(TOR.poll);
      TOR.poll = null;
    }
  }, 1500);
}

async function torStart() {
  if (TOR.running) return { ok: true };
  const deps = torDeps();
  const missing = Object.entries(deps).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error("missing: " + missing.join(", ") + " — run scripts/tor-setup.sh");

  TOR.error = "";
  TOR.socks = false;
  TOR.status = "starting";
  torBroadcastState();
  torLog("starting");

  try {
    killPattern("x11vnc -display " + XT);
    killPattern("x11vnc -rfbport 5900");
    killPattern("websockify 127.0.0.1:6080");
    if (!(await waitPortFree(5900, 5000))) torLog("warning: 5900 still busy after 5s");
    if (!(await waitPortFree(6080, 5000))) torLog("warning: 6080 still busy after 5s");

    await freshDisplay();

    fs.mkdirSync(TOR_PROFILE, { recursive: true });
    await fsp.writeFile(path.join(TOR_PROFILE, "user.js"), TOR_PREFS);

    const env = { ...process.env, HOME: TOR_HOME, DISPLAY: XT };
    if (AS_ROOT) env.MOZ_DISABLE_CONTENT_SANDBOX = "1";
    delete env.TOR_SKIP_LAUNCH;

    TOR.proc = spawn(torBin(), ["--display", XT, "--", "-profile", TOR_PROFILE, "-no-remote"], {
      env, detached: true, stdio: ["ignore", "pipe", "pipe"]
    });
    TOR.proc.stdout.on("data", d => torLog("[browser] " + d.toString().trim().slice(0, 200)));
    TOR.proc.stderr.on("data", d => { const s = d.toString().trim(); if (s) torLog("[browser] " + s.slice(0, 200)); });
    TOR.proc.on("exit", code => {
      torLog("browser exited (" + code + ")");
      torStop(true).catch(() => {});
    });
    torLog("browser launched — tor-launcher is bootstrapping");

    await startVnc();
    await startWs();
    torLog("viewer bridge ready — connect the pane");

    TOR.running = true;
    TOR.status = "booting";
    torBroadcastState();
    watchBootstrap();
    return { ok: true };
  } catch (e) {
    TOR.error = e.message;
    TOR.status = "failed";
    torBroadcastState();
    torLog("failed: " + e.message);
    await torStop(true).catch(() => {});
    throw e;
  }
}

async function torStop(quiet) {
  if (TOR.poll) { clearInterval(TOR.poll); TOR.poll = null; }
  if (!quiet) { TOR.status = "stopping"; torBroadcastState(); }
  for (const p of [TOR.ws, TOR.vnc, TOR.proc]) {
    if (p && p.pid) { try { process.kill(-p.pid, "SIGTERM"); } catch { try { p.kill("SIGTERM"); } catch {} } }
  }
  TOR.ws = null; TOR.vnc = null; TOR.proc = null;
  killPattern("websockify 127.0.0.1:6080");
  killPattern("x11vnc -display " + XT);
  killPattern("x11vnc -rfbport 5900");
  killPattern("tor-browser/Browser/firefox");
  killPattern("tor-browser/Browser/TorBrowser/Tor/tor");
  TOR.running = false;
  TOR.socks = false;
  if (!quiet) { TOR.status = "idle"; torLog("stopped"); torBroadcastState(); }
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

    if (p === "/vnc/ws") return json(res, 426, { error: "upgrade required" });
    if (p.startsWith("/vnc/")) {
      if (!NOVNC) return json(res, 503, { error: "noVNC not installed — run scripts/tor-setup.sh" });
      const rel = decodeURIComponent(p.slice(5));
      const full = path.normalize(path.join(NOVNC, rel));
      if (!full.startsWith(NOVNC)) return json(res, 403, { error: "outside" });
      const buf = await fsp.readFile(full).catch(() => null);
      if (!buf) return json(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": MIME[path.extname(full).toLowerCase()] || "application/octet-stream", "cache-control": "no-cache" });
      return res.end(buf);
    }

    if (p === "/api/tor/state") {
      return json(res, 200, { running: TOR.running, status: TOR.status, error: TOR.error, socks: TOR.socks, deps: torDeps(), log: TOR.log.slice(-80) });
    }
    if (p === "/api/tor/status") {
      return json(res, 200, { running: TOR.running, status: TOR.status, error: TOR.error, socks: TOR.socks });
    }
    if (p === "/api/tor/start" && m === "POST") return json(res, 200, await torStart());
    if (p === "/api/tor/stop" && m === "POST") { await torStop(false); return json(res, 200, { ok: true }); }
    if (p === "/api/tor/log") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write("retry: 1500\n\n");
      TOR.clients.add(res);
      res.write("data: " + JSON.stringify({ t: "state", status: TOR.status, error: TOR.error, running: TOR.running, socks: TOR.socks }) + "\n\n");
      for (const line of TOR.log.slice(-60)) res.write("data: " + JSON.stringify({ t: "log", line }) + "\n\n");
      const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15000);
      req.on("close", () => { clearInterval(ping); TOR.clients.delete(res); });
      return;
    }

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
      if (m === "GET") {
        vRevive();
        vRefreshLimits(2).catch(() => {});
        return json(res, 200, {
          accounts: vState.accounts.map(({ jwt, ...a }) => a),
          limit: VLIMIT,
          lastError: vState.lastError
        });
      }
      if (m === "POST") {
        const b = parseJson(await readBody(req));
        const raw = (b.cookie || b.key || "").trim();
        if (!raw) return json(res, 400, { error: "cookie or key required" });
        const isClerk = !!b.cookie || (/^eyJ[\w-]*\.[\w-]*\.[\w-]*$/.test(raw) && raw.length > 120);
        if (isClerk) {
          if (b.check) {
            const probe = await vProbeCookie(raw);
            if (probe.err) return json(res, 400, { error: probe.err });
            return json(res, 200, { check: true, remaining: probe.remaining, resetAt: probe.resetAt });
          }
          try {
            const acct = await vAddCookie(raw, b.label);
            const { jwt, ...out } = acct;
            return json(res, 200, { account: out });
          } catch (e) {
            return json(res, 400, { error: "cookie rejected: " + e.message });
          }
        }
        const acct = { id: crypto.randomBytes(4).toString("hex"), kind: "key", key: raw, label: (b.label || "").trim() || "key " + raw.slice(0, 6), sentToday: 0, day: vToday(), limit: VLIMIT, lastUsed: null, dead: false, exhausted: false };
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
    const vLim = /^\/api\/venice\/limits\/([\w-]+)$/.exec(p);
    if (vLim && m === "POST") {
      const a = vState.accounts.find(x => x.id === vLim[1]);
      if (!a) return json(res, 404, { error: "unknown account" });
      let lim = null;
      try { a.jwt = vJwt(a); lim = await vLimits(a); } catch (e) { return json(res, 502, { error: e.message }); }
      a.jwt = null;
      if (!lim) return json(res, 502, { error: "rate-limits refused" });
      a.remaining = lim.remaining; a.resetAt = lim.resetAt; a.checkedAt = Date.now();
      a.exhausted = lim.remaining === 0;
      await vSave();
      return json(res, 200, { remaining: a.remaining, resetAt: a.resetAt });
    }
    if (p === "/api/venice/provision" && m === "POST") {
      const b = parseJson(await readBody(req));
      return json(res, 200, await vProvision(Math.max(1, Math.min(10, Number(b.want) || 1))));
    }
    if (p === "/api/venice/chat" && m === "POST") return await vChat(req, res);
    if (p === "/api/venice/diag") return json(res, 200, {
      accounts: vState.accounts.map(a => ({ id: a.id, kind: a.kind, label: a.label, sentToday: a.sentToday, remaining: a.remaining, resetAt: a.resetAt, dead: a.dead, exhausted: a.exhausted })),
      lastError: vState.lastError,
      transport: ciPick() || "not installed",
      path: process.env.VENICE_CHAT_PATH || "default",
      keysInEnv: (process.env.VENICE_KEYS || "").split(/[,\s]+/).filter(Boolean).length
    });

    if (p === "/api/chrome/start" && m === "POST") return json(res, 200, await chromeStart());
    if (p === "/api/chrome/close" && m === "POST") { await chromeClose(); return json(res, 200, { ok: true }); }
    if (p === "/api/chrome/open" && m === "POST") {
      if (!CH.cdp) await chromeStart();
      const b = parseJson(await readBody(req));
      await navTo(b.url);
      return json(res, 200, { ok: true });
    }
    if (p === "/api/chrome/quality" && m === "POST") {
      const b = parseJson(await readBody(req));
      return json(res, 200, { quality: await setQuality(b.quality) });
    }

    if (p === "/api/chrome/frame") {
      if (req.socket) req.socket.setNoDelay(true);
      const since = Number(u.searchParams.get("since") || 0);
      let done = false;
      const flush = () => {
        if (!FR.buf) {
          res.writeHead(204, { "cache-control": "no-store", "x-frame-seq": String(FR.seq) });
          return res.end();
        }
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "content-length": FR.buf.length,
          "cache-control": "no-store",
          "x-frame-seq": String(FR.seq),
          "x-frame-w": String(FR.meta?.deviceWidth || FR.vw),
          "x-frame-h": String(FR.meta?.deviceHeight || FR.vh)
        });
        res.end(FR.buf);
        ackFrame();
      };
      if (FR.buf && FR.seq > since) return flush();
      let timer = null;
      const wake = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        FR.waiters.delete(wake);
        flush();
      };
      FR.waiters.add(wake);
      timer = setTimeout(wake, 1400);
      res.on("close", () => { if (timer) clearTimeout(timer); FR.waiters.delete(wake); done = true; });
      return;
    }

    if (p === "/api/chrome/act" && m === "POST") {
      const sid = activeSid();
      if (!sid) return json(res, 400, { error: "no tab" });
      const b = parseJson(await readBody(req));
      if (b.kind === "hover" || b.kind === "press" || b.kind === "release" || b.kind === "move" || b.kind === "wheel") await mouseEvent(b.kind, b);
      else if (b.kind === "viewport") await setViewport(b.w, b.h);
      else if (b.kind === "char") await typeChar(String(b.text || ""));
      else if (b.kind === "type") await CH.cdp.send("Input.insertText", { text: String(b.text || "") }, sid).catch(() => {});
      else if (b.kind === "key") await sendKey(b.key);
      else if (b.kind === "reload") await CH.cdp.send("Page.reload", {}, sid).catch(() => {});
      else if (b.kind === "back") await CH.cdp.send("Runtime.evaluate", { expression: "history.back()" }, sid).catch(() => {});
      else if (b.kind === "forward") await CH.cdp.send("Runtime.evaluate", { expression: "history.forward()" }, sid).catch(() => {});
      return json(res, 200, { ok: true });
    }

    if (p === "/api/chrome/tab" && m === "POST") {
      if (!CH.cdp) return json(res, 400, { error: "browser not running" });
      const b = parseJson(await readBody(req));
      if (b.kind === "new") await newTarget("about:blank");
      else if (b.kind === "close" && b.id) {
        await CH.cdp.send("Target.closeTarget", { targetId: b.id }).catch(() => {});
        await new Promise(r => setTimeout(r, 180));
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
      return json(res, 200, { running: CH.running, mode: "headful", display: CH.display, displayReady: CH.displayReady, tabs: CH.tabs, active: CH.active, downloads: [...CH.downloads.values()], meta: { url: "" }, proxy: CH.proxy, quality: CH.quality, dpr: CH.dpr });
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
      if (req.socket) req.socket.setNoDelay(true);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "access-control-allow-origin": "*" });
      res.write("retry: 1500\n\n");
      CH.clients.add(res);
      res.write("data: " + JSON.stringify({ t: "meta", url: "", downloads: [...CH.downloads.values()], mode: "headful", display: CH.display, displayReady: CH.displayReady, quality: CH.quality }) + "\n\n");
      res.write("data: " + JSON.stringify({ t: "cur", c: CH.cursor || "default" }) + "\n\n");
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

/* websocket proxy: browser -> us -> websockify. both legs are ws-framed so a
   message pipe is all that is needed */
if (WSMod) {
  const { WebSocketServer, WebSocket } = WSMod;
  const wss = new WebSocketServer({ noServer: true, handleProtocols: () => "binary" });
  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname !== "/vnc/ws") { try { socket.destroy(); } catch {} return; }
    wss.handleUpgrade(req, socket, head, client => {
      if (!TOR.running) { try { client.close(1011, "vnc not running"); } catch {} return; }
      const up = new WebSocket("ws://127.0.0.1:6080/websockify", ["binary"]);
      const pending = [];
      up.on("open", () => { for (const m of pending) up.send(m, { binary: true }); pending.length = 0; });
      client.on("message", (data, isBin) => {
        if (up.readyState === WebSocket.OPEN) up.send(data, { binary: isBin });
        else if (pending.length < 512) pending.push(data);
      });
      up.on("message", (data, isBin) => { if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBin }); });
      client.on("close", () => { try { up.close(); } catch {} });
      up.on("close", () => { try { client.close(); } catch {} });
      client.on("error", () => { try { up.close(); } catch {} });
      up.on("error", () => { try { client.close(); } catch {} });
    });
  });
}

process.on("exit", () => { killPattern("websockify 127.0.0.1:6080"); killPattern("x11vnc -display " + XT); });

server.listen(PORT, () => {
  console.log("loli finder server on http://localhost:" + PORT);
  console.log("chrome bin: " + (chromeBin() || "MISSING — install chrome"));
  console.log("proxy: " + (CH.proxy || "none"));
  console.log("frame quality: " + CH.quality + " dpr: " + CH.dpr);
  console.log("tor browser: " + (torInstalled() ? "installed" : "MISSING — run scripts/tor-setup.sh"));
  console.log("novnc: " + (NOVNC || "MISSING — run scripts/tor-setup.sh"));
  console.log("curl-impersonate: " + (ciPick() || "not installed yet — fetched on first send"));
  console.log("venice accounts: " + vState.accounts.length);
  console.log("running as root: " + AS_ROOT);
});
