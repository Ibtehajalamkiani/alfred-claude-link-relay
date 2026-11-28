// alfred-claude-link relay (Render web service, zero dependencies).
import http from "node:http";
const SECRET = process.env.RELAY_SECRET || "";
const queue = [];
const pending = new Map();
const waiters = [];
function give(item) { const w = waiters.shift(); if (w) w(item); else queue.push(item); }
function take() {
  if (queue.length) return Promise.resolve(queue.shift());
  return new Promise((resolve) => {
    const waiter = (item) => resolve(item);
    waiters.push(waiter);
    setTimeout(() => { const i = waiters.indexOf(waiter); if (i >= 0) { waiters.splice(i, 1); resolve(null); } }, 25000);
  });
}
function readBody(req) { return new Promise((resolve) => { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8"))); }); }
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/health") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("ok"); }
    if (url.pathname === "/poll") {
      if (req.headers["x-relay-secret"] !== SECRET) { res.writeHead(403); return res.end("forbidden"); }
      const item = await take();
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(item || { empty: true }));
    }
    if (url.pathname === "/respond") {
      if (req.headers["x-relay-secret"] !== SECRET) { res.writeHead(403); return res.end("forbidden"); }
      const data = JSON.parse(await readBody(req));
      const resolve = pending.get(data.id);
      if (resolve) { pending.delete(data.id); resolve(data); }
      res.writeHead(200); return res.end("ok");
    }
    if (url.pathname.startsWith("/mcp/")) {
      const body = await readBody(req);
      const id = crypto.randomUUID();
      const result = new Promise((resolve) => pending.set(id, resolve));
      give({ id, path: url.pathname, body });
      const data = await result;
      res.writeHead(data.status || 200, { "content-type": data.contentType || "application/json" });
      return res.end(data.body);
    }
    res.writeHead(404); return res.end("not found");
  } catch (e) { res.writeHead(500, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: String(e) })); }
});
const port = process.env.PORT || 10000;
server.listen(port, () => console.log("relay listening on", port));
