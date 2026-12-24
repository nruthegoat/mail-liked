import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const PORT = Number(process.env.PORT || 8787);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TTL = 5 * 60 * 1000;
const cache = new Map();
const here = path.dirname(fileURLToPath(import.meta.url));

async function upstream(url){
  const hit = cache.get(url);
  if(hit && Date.now() - hit.t < TTL) return hit.body;

  let lastErr;
  for(let i = 0; i < 3; i++){
    try{
      const r = await fetch(url, {
        headers: {
          "user-agent": UA,
          "accept": "text/html,application/xhtml+xml,*/*;q=0.8",
          "accept-language": "ru,en;q=0.8"
        },
        redirect: "follow"
      });
      const body = await r.text();
      if(!r.ok) throw new Error("upstream " + r.status);
      cache.set(url, { t: Date.now(), body });
      if(cache.size > 200) cache.delete(cache.keys().next().value);
      return body;
    }catch(e){
      lastErr = e;
      await new Promise(r => setTimeout(r, 1200 * (i + 1)));
    }
  }
  throw lastErr;
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("access-control-allow-origin", "*");

  if(u.pathname === "/" || u.pathname === "/index.html"){
    try{
      const html = await readFile(path.join(here, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    }catch{
      res.writeHead(404);
      return res.end("index.html not found — upload it next to server.mjs");
    }
  }

  if(u.pathname === "/fetch"){
    const target = u.searchParams.get("url");
    if(!target){ res.writeHead(400); return res.end("missing ?url="); }

    let host;
    try{ host = new URL(target).hostname; }catch{ res.writeHead(400); return res.end("bad url"); }
    if(!/(^|\.)mail\.ru$/.test(host)){ res.writeHead(403); return res.end("only mail.ru"); }

    try{
      const body = await upstream(target);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(body);
      console.log("200", body.length, target);
    }catch(e){
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("upstream: " + e.message);
      console.log("ERR", e.message, target);
    }
    return;
  }

  res.writeHead(404);
  res.end("not found");
}).listen(PORT, () => console.log("listening on :" + PORT));
