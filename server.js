// Copyright 2026 Ahlem Jaouadi
// SPDX-License-Identifier: Apache-2.0
// Kubooth — volunteer shifts for community booths. Tiny self-hosted sign-up server (no dependencies).
// Serves public/index.html and a small JSON API backed by a JSON file.
//   PORT         (default 8080)
//   DATA_DIR     (default ./data)  -> db.json lives here, mount a volume
//   ADMIN_TOKEN  (required)        -> open the page once with ?admin=<token>
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const DB_FILE = path.join(DATA_DIR, "db.json");
const PAGE = fs.readFileSync(path.join(__dirname, "public", "index.html"));

if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 12) {
  console.error("ADMIN_TOKEN must be set (at least 12 characters).");
  process.exit(1);
}

// Valid slot ids — must match the page.
const SLOT_IDS = new Set();
["d1", "d2", "d3"].forEach((d, i) => {
  const starts = ["0800", "0930", "1100", "1230", "1400", "1530", "1700"];
  if (i === 0) starts.unshift("0730");
  starts.forEach((s) => SLOT_IDS.add(d + "_" + s));
});
const BADGES = new Set(["todo", "sent", "ok"]);

// ---- storage -------------------------------------------------------------
fs.mkdirSync(DATA_DIR, { recursive: true });
let db = { entries: [], contacts: {}, communities: [] };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, "utf8"))); } catch (_) {}
let saving = Promise.resolve();
function persist() {
  const snapshot = JSON.stringify(db, null, 1);
  saving = saving.then(() => {
    const tmp = DB_FILE + ".tmp";
    fs.writeFileSync(tmp, snapshot);
    fs.renameSync(tmp, DB_FILE); // atomic replace
  }).catch((e) => console.error("save failed", e));
  return saving;
}

// ---- helpers -------------------------------------------------------------
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const isAdmin = (req) => safeEq(req.headers["x-admin-token"] || "", ADMIN_TOKEN);
const str = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);

function send(res, code, body, type = "application/json; charset=utf-8") {
  res.writeHead(code, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 16 * 1024) { reject(new Error("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || "{}")); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

// simple per-IP rate limit for writes: 30 per 10 minutes
const hits = new Map();
function limited(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const now = Date.now(), win = 10 * 60 * 1000;
  const arr = (hits.get(ip) || []).filter((t) => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 30;
}

function publicState(admin) {
  return {
    admin,
    communities: db.communities,
    entries: db.entries.map(({ editHash, ...e }) => e),
    contacts: admin ? db.contacts : undefined,
  };
}

// ---- routes --------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (req.method === "GET" && (p === "/" || p === "/index.html")) return send(res, 200, PAGE, "text/html; charset=utf-8");
    if (req.method === "GET" && p === "/healthz") return send(res, 200, { ok: true });
    if (req.method === "GET" && p === "/api/state") return send(res, 200, publicState(isAdmin(req)));

    if (req.method === "POST" && p === "/api/entries") {
      if (limited(req)) return send(res, 429, { error: "too many requests" });
      const b = await readBody(req);
      const name = str(b.name, 60);
      const slots = Array.isArray(b.slots) ? [...new Set(b.slots.map(String))].filter((s) => SLOT_IDS.has(s)) : [];
      if (!name || !slots.length) return send(res, 400, { error: "name and slots required" });
      if (db.entries.length >= 500) return send(res, 507, { error: "full" });
      const id = crypto.randomBytes(9).toString("base64url");
      const editToken = crypto.randomBytes(18).toString("base64url");
      db.entries.push({ id, name, community: str(b.community, 60) || "other", slots, note: str(b.note, 140), badge: "todo", createdAt: Date.now(), editHash: sha(editToken) });
      const email = str(b.email, 120);
      if (email) db.contacts[id] = email;
      await persist();
      return send(res, 201, { id, editToken });
    }

    const m = p.match(/^\/api\/entries\/([A-Za-z0-9_-]{6,40})$/);
    if (m) {
      const e = db.entries.find((x) => x.id === m[1]);
      if (!e) return send(res, 404, { error: "not found" });
      const admin = isAdmin(req);
      const owner = req.headers["x-edit-token"] && safeEq(sha(req.headers["x-edit-token"]), e.editHash);
      if (req.method === "DELETE") {
        if (!admin && !owner) return send(res, 403, { error: "forbidden" });
        db.entries = db.entries.filter((x) => x !== e);
        delete db.contacts[e.id];
        await persist();
        return send(res, 200, { ok: true });
      }
      if (req.method === "PATCH") {
        if (!admin) return send(res, 403, { error: "forbidden" });
        const b = await readBody(req);
        if (b.badge && BADGES.has(b.badge)) e.badge = b.badge;
        await persist();
        return send(res, 200, { ok: true });
      }
    }

    const mc = p.match(/^\/api\/communities\/(.+)$/);
    if (req.method === "DELETE" && mc) {
      if (!isAdmin(req)) return send(res, 403, { error: "forbidden" });
      const name = decodeURIComponent(mc[1]).toLowerCase();
      db.communities = db.communities.filter((c) => c.toLowerCase() !== name);
      await persist();
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && p === "/api/communities") {
      if (!isAdmin(req)) return send(res, 403, { error: "forbidden" });
      const b = await readBody(req);
      const name = str(b.name, 60);
      if (name && !db.communities.some((c) => c.toLowerCase() === name.toLowerCase())) db.communities.push(name);
      await persist();
      return send(res, 200, { ok: true });
    }

    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 400, { error: "bad request" });
  }
});

server.listen(PORT, () => console.log("kubooth on :" + PORT));
process.on("SIGTERM", () => saving.finally(() => process.exit(0)));
