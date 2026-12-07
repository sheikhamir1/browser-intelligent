#!/usr/bin/env node
/**
 * LAN preview server for the built app (mobile / second-device testing).
 *
 * `npm run dev` is localhost-only and `vite preview` has no `/api` proxy, so a
 * phone on the same Wi-Fi cannot use the desktop's `http://localhost:5173` (on the
 * phone, `localhost` IS the phone). This serves `frontend/dist` with SPA fallback,
 * binds every interface, and proxies `/api/*` to the running backend - with two
 * details that are load-bearing here:
 *
 *  1. **SSE is streamed, never buffered.** `/api/chat/stream` and
 *     `/api/ingest/jobs/stream` are chunked; buffering them would make chat and
 *     job progress hang. The backend response is piped straight through.
 *  2. **Host/Origin are rewritten to loopback.** The backend's HostOriginGuard
 *     rejects foreign hosts/origins (DNS-rebinding defense). The browser on the
 *     phone sends `Host: 192.168.x.y` / `Origin: http://192.168.x.y`, which the
 *     guard would 403. We forward `Host`/`X-Forwarded-Host: 127.0.0.1` and drop
 *     `Origin`, so proxied calls pass exactly like a localhost request would.
 *
 * No dependencies. Ports follow the repo rule: if the desired port is busy,
 * increment until one is free (never kill another process).
 *
 * Usage:
 *   node scripts/serve-lan.mjs [--port 5181] [--backend 8001] [--host 0.0.0.0]
 *   node scripts/serve-lan.mjs --cert 192.168.0.3.pem --key 192.168.0.3-key.pem
 *   BACKEND_PORT=8002 npm run serve:lan
 *
 * NOTE: `http://<lan-ip>:<port>` is NOT a secure context, so the service worker
 * (install/offline) will not register on a phone over plain HTTP LAN. iPhones have
 * no USB port-forwarding, so to test the real PWA on iOS you must serve HTTPS that
 * the phone trusts. Generate a trusted LAN cert with mkcert, e.g.:
 *   mkcert -install
 *   mkcert 192.168.0.3 localhost
 * then pass `--cert 192.168.0.3+1.pem --key 192.168.0.3+1-key.pem`. Install the
 * mkcert root CA (`mkcert -CAROOT`/rootCA.pem) on the iPhone and enable full trust,
 * then open `https://<lan-ip>:<port>` - the service worker will register.
 */

import http from "node:http";
import https from "node:https";
import { createReadStream, promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { URL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, "..", "dist");

function parseIntArg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  if (i !== -1 && process.argv[i + 1]) {
    const n = Number.parseInt(process.argv[i + 1], 10);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

let PORT = parseIntArg("--port", Number(process.env.PORT) || 5181);
const BACKEND = parseIntArg("--backend", Number(process.env.BACKEND_PORT) || 8001);
const HOST = (() => {
  const i = process.argv.indexOf("--host");
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : "0.0.0.0";
})();

function stringArg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

const CERT = stringArg("--cert", process.env.TLS_CERT);
const KEY = stringArg("--key", process.env.TLS_KEY);
if (Boolean(CERT) !== Boolean(KEY)) {
  console.error("Pass both --cert and --key (or neither) for TLS.");
  process.exit(1);
}
const USE_TLS = Boolean(CERT && KEY);
const SCHEME = USE_TLS ? "https" : "http";
const tlsOptions = USE_TLS
  ? { cert: readFileSync(path.resolve(CERT)), key: readFileSync(path.resolve(KEY)) }
  : undefined;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection"]);

function lanIPv4() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) {
        out.push({ name, address: a.address });
      }
    }
  }
  return out;
}

function proxyApi(req, res) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (key === "host" || key === "origin" || key === "x-forwarded-host" || key === "x-forwarded-proto") continue;
    headers[key] = value;
  }
  // Satisfy the backend Host/Origin guard as a loopback request.
  headers.host = `127.0.0.1:${BACKEND}`;
  headers["x-forwarded-host"] = "127.0.0.1";
  headers["x-forwarded-proto"] = "http";

  const upstream = http.request({ host: "127.0.0.1", port: BACKEND, path: req.url, method: req.method, headers }, (up) => {
    const outHeaders = {};
    for (const [key, value] of Object.entries(up.headers)) {
      if (HOP_BY_HOP.has(key.toLowerCase()) || key.toLowerCase() === "content-length") continue;
      outHeaders[key] = value;
    }
    // Keep signalling for streamed responses; harmless for JSON.
    outHeaders["x-accel-buffering"] = "no";
    res.writeHead(up.statusCode || 502, outHeaders);
    up.pipe(res);
  });

  upstream.on("error", (error) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const body = JSON.stringify({ detail: `LAN proxy: backend unreachable on 127.0.0.1:${BACKEND} (${error.message})` });
    res.writeHead(502, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });

  // Abort the upstream only if the client really goes away mid-response. Do NOT
  // use req "close": for a GET it fires as soon as the (empty) request body ends,
  // which would destroy the upstream before it can answer ("socket hang up").
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.pipe(upstream);
}

async function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://lan").pathname);
  } catch {
    res.writeHead(400).end("bad request");
    return;
  }
  if (pathname.includes("\0")) {
    res.writeHead(400).end("bad request");
    return;
  }

  let target = path.resolve(DIST, "." + pathname);
  // Path-traversal guard: never escape dist/.
  if (!target.startsWith(DIST + path.sep) && target !== DIST) {
    res.writeHead(403).end("forbidden");
    return;
  }

  let stats = await fs.stat(target).catch(() => null);
  if (!stats || stats.isDirectory()) {
    // SPA fallback for client-side routes (but not for asset-looking misses).
    const looksLikeAsset = path.extname(pathname) !== "";
    if (looksLikeAsset && stats) {
      res.writeHead(404).end("not found");
      return;
    }
    target = path.join(DIST, "index.html");
    stats = await fs.stat(target).catch(() => null);
    if (!stats) {
      res.writeHead(404).end("frontend/dist not built - run: npm run build");
      return;
    }
  }

  const ext = path.extname(target).toLowerCase();
  const base = path.basename(target);
  res.setHeader("content-type", MIME[ext] || "application/octet-stream");
  res.setHeader("content-length", stats.size);
  if (base === "sw.js") {
    res.setHeader("cache-control", "no-cache");
    res.setHeader("service-worker-allowed", "/");
  } else if (pathname.startsWith("/assets/")) {
    res.setHeader("cache-control", "public, immutable, max-age=2592000");
  } else if (ext === ".html") {
    res.setHeader("cache-control", "no-cache");
  }

  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(target)
    .on("error", () => res.destroy())
    .pipe(res);
}

const handleRequest = (req, res) => {
  res.socket?.setNoDelay(true);
  const pathname = (() => {
    try {
      return new URL(req.url, "http://lan").pathname;
    } catch {
      return req.url;
    }
  })();
  if (pathname.startsWith("/api/")) proxyApi(req, res);
  else serveStatic(req, res);
};

const server = USE_TLS ? https.createServer(tlsOptions, handleRequest) : http.createServer(handleRequest);

function listen(port, attemptsLeft = 25) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      if (error.code === "EADDRINUSE" && attemptsLeft > 0) {
        const next = port + 1;
        console.log(`port ${port} busy -> trying ${next} (ports are never killed)`);
        server.removeListener("listening", onListening);
        server.removeListener("error", onError);
        resolve(listen(next, attemptsLeft - 1));
      } else {
        reject(error);
      }
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, HOST);
  });
}

(async () => {
  const built = await fs.stat(path.join(DIST, "index.html")).catch(() => null);
  if (!built) {
    console.error(`No build found at ${DIST}. Run: npm run build`);
    process.exit(1);
  }
  const chosen = await listen(PORT);
  PORT = chosen;
  const ips = lanIPv4();
  console.log("");
  console.log(`Serving frontend/dist  ->  backend 127.0.0.1:${BACKEND}   (${USE_TLS ? "TLS on" : "plain HTTP"})`);
  console.log(`  Local : ${SCHEME}://localhost:${PORT}`);
  for (const { name, address } of ips) {
    console.log(`  LAN   : ${SCHEME}://${address}:${PORT}    (${name})  <- open this on your phone`);
  }
  if (!ips.length) console.log("  LAN   : (no non-internal IPv4 found - are you on Wi-Fi/Ethernet?)");
  console.log("");
  if (USE_TLS) {
    console.log("HTTPS is on: the phone gets a SECURE context, so install + offline work -");
    console.log("as long as the phone trusts this cert. Install the mkcert root CA");
    console.log("(`mkcert -CAROOT`/rootCA.pem) on the iPhone, then Settings > General >");
    console.log("VPN & Device Management > Install, then Settings > General > About >");
    console.log("Certificate Trust Settings > enable full trust for it.");
  } else {
    console.log("PWA install/offline needs a SECURE context: plain http://<lan-ip> will NOT");
    console.log("register the service worker on a phone. Re-run with --cert/--key from mkcert");
    console.log("(see header comment) so the phone can use https://<lan-ip> and install the PWA.");
  }
  console.log("If the phone cannot connect, allow inbound TCP for this port in Windows Firewall.");
  console.log("Press Ctrl+C to stop.");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
