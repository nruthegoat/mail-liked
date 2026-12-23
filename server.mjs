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

function send(res, status, type, body){
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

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
  }, r => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && depth < 4){
      return proxy(new URL(r.headers.location, u).href, cookie, res, depth + 1);
    }
    const chunks = [];
    r.on("data", c => chunks.push(c));
    r.on("end", () => {
      // true upstream status passes through untouched — a 404 stays a 404
      res.writeHead(r.statusCode, {
        "content-type": r.headers["content-type"] || "text/html; charset=utf-8",
        "cache-control": "no-store",
        "access-control-allow-origin": "*"
      });
      res.end(Buffer.concat(chunks));
    });
  });

  req.on("timeout", () => { req.destroy(); send(res, 504, "text/plain", "upstream timeout"); });
  req.on("error", e => { if (!res.headersSent) send(res, 502, "text/plain", "upstream error: " + e.message); });
  req.end();
}

http.createServer((req, res) => {
  const here = new URL(req.url, "http://x");

  if (here.pathname === "/fetch" || (here.pathname === "/" && here.searchParams.has("url"))){
    const target = here.searchParams.get("url");
    if (!target) return send(res, 400, "text/plain", "missing url");
    return proxy(target, req.headers["x-mr-cookie"] || "", res);
  }

  const rel = here.pathname === "/" ? "index.html" : here.pathname.replace(/^\/+/, "");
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
}).listen(PORT, () => console.log("on " + PORT));
