// alfred-claude-link relay (Render web service, zero dependencies).
// claude.ai POSTs MCP requests to /mcp/<token>/; the request is held open
// in memory until Alfred's VM (outbound long-poll via /poll) picks it up,
// executes it against the local MCP server, and posts the response back
// via /respond. Single process, so in-memory state is shared.
//
// 2026-12-02 (Claude): bounded waits and a bounded queue.
//   - Every held request gets a 120 s deadline: if no /respond arrives in
//     time, the caller gets 504 and the entry is dropped. (The VM poller
//     already gives up on the local call at 120 s, so this matches it.)
//   - Expired items still in the queue are discarded before /poll hands
//     them out, so the VM never runs work nobody is waiting for any more.
//   - The queue and the pending map are capped: overflow gets 503 instead
//     of growing memory without limit.
import http from "node:http";
import fs from "node:fs";

// The Alfred voice page, served same-origin from this relay so the
// browser needs no cross-origin permission to reach the voice door.
let ALFRED_PAGE = "";
try {
  ALFRED_PAGE = fs.readFileSync(new URL("./alfred.html", import.meta.url), "utf8");
} catch {}

const SECRET = process.env.RELAY_SECRET || "";
const WAIT_MS = 120000;     // max time a caller is held waiting for the VM
const MAX_QUEUE = 50;       // max items waiting to be picked up by the VM
const MAX_PENDING = 100;    // max callers held open at once
const queue = []; // [{id, path, body, expires}]
const pending = new Map(); // id -> (responseObj) => void
const waiters = []; // poll resolve functions

function give(item) {
  const w = waiters.shift();
  if (w) w(item);
  else queue.push(item);
}

function dropExpired() {
  const now = Date.now();
  while (queue.length && queue[0].expires <= now) queue.shift();
}

function take() {
  dropExpired();
  if (queue.length) return Promise.resolve(queue.shift());
  return new Promise((resolve) => {
    const waiter = (item) => resolve(item);
    waiters.push(waiter);
    setTimeout(() => {
      const i = waiters.indexOf(waiter);
      if (i >= 0) {
        waiters.splice(i, 1);
        resolve(null);
      }
    }, 25000);
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("ok");
    }
    if (url.pathname === "/alfred" && req.method === "GET" && ALFRED_PAGE) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      return res.end(ALFRED_PAGE);
    }
    if (url.pathname === "/poll") {
      if (req.headers["x-relay-secret"] !== SECRET) {
        res.writeHead(403);
        return res.end("forbidden");
      }
      const item = await take();
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(item || { empty: true }));
    }
    if (url.pathname === "/respond") {
      if (req.headers["x-relay-secret"] !== SECRET) {
        res.writeHead(403);
        return res.end("forbidden");
      }
      const data = JSON.parse(await readBody(req));
      const resolve = pending.get(data.id);
      if (resolve) {
        pending.delete(data.id);
        resolve(data);
      }
      res.writeHead(200);
      return res.end("ok");
    }
    if (url.pathname.startsWith("/mcp/")) {
      // Browser clients (Alfred voice page) need CORS: answer preflight
      // here at the relay, and stamp the allow-origin header on the
      // relayed response. Server-to-server MCP traffic is unaffected.
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers":
            "content-type, authorization, mcp-session-id, mcp-protocol-version",
          "access-control-max-age": "86400",
        });
        return res.end();
      }
      dropExpired();
      if (queue.length >= MAX_QUEUE || pending.size >= MAX_PENDING) {
        res.writeHead(503, {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
          "retry-after": "10",
        });
        return res.end(JSON.stringify({ error: "relay busy" }));
      }
      const body = await readBody(req);
      const id = crypto.randomUUID();
      const expires = Date.now() + WAIT_MS;
      const result = new Promise((resolve) => {
        pending.set(id, resolve);
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            resolve({
              status: 504,
              contentType: "application/json",
              body: JSON.stringify({ error: "relay timeout" }),
            });
          }
        }, WAIT_MS);
      });
      give({ id, path: url.pathname, body, expires });
      const data = await result;
      res.writeHead(data.status || 200, {
        "content-type": data.contentType || "application/json",
        "access-control-allow-origin": "*",
      });
      return res.end(data.body);
    }
    res.writeHead(404);
    return res.end("not found");
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: String(e) }));
  }
});

const port = process.env.PORT || 10000;
server.listen(port, () => console.log("relay listening on", port));
