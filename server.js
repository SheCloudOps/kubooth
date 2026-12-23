// Copyright 2026 Ahlem Jaouadi
// SPDX-License-Identifier: Apache-2.0
// Kubooth — volunteer shifts for community booths. Tiny self-hosted sign-up server (no dependencies).
// Serves public/index.html and a small JSON API backed by a JSON file.
//   PORT         (default 8080)
//   DATA_DIR     (default ./data)  -> db.json lives here, mount a volume
//   EVENT_FILE   (default ./event.json) -> dates, slots, communities, practical info
//   ADMIN_TOKEN  (required)        -> the code to type on the /admin page
//   TRUST_PROXY  (default false)   -> set to "true" only behind a reverse proxy
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const DB_FILE = path.join(DATA_DIR, "db.json");
const EVENT_FILE = process.env.EVENT_FILE || path.join(__dirname, "event.json");
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

if (!ADMIN_TOKEN || ADMIN_TOKEN.length < 12) {
  console.error("ADMIN_TOKEN must be set (at least 12 characters).");
  process.exit(1);
}

// ---- event ---------------------------------------------------------------
// Checks event.json at startup, so that a typo fails early with a clear message.
function loadEvent(file) {
  const ev = JSON.parse(fs.readFileSync(file, "utf8"));
  const need = (ok, msg) => { if (!ok) throw new Error(msg); };
  const text = (v) => (typeof v === "string" && v) || (v && typeof v === "object" && !Array.isArray(v) && Object.values(v).length && Object.values(v).every((x) => typeof x === "string"));
  need(text(ev.title), "title is required");
  need(!ev.subtitle || text(ev.subtitle), "subtitle must be text");
  const types = Object.assign({ open: { label: { en: "At the booth", fr: "Sur le stand" }, volunteers: 2 } }, ev.slotTypes);
  for (const [k, v] of Object.entries(types)) {
    need(text(v.label), `slotTypes.${k}: label is required`);
    need(Number.isInteger(v.volunteers) && v.volunteers > 0, `slotTypes.${k}: volunteers must be a whole number above 0`);
  }
  need(Array.isArray(ev.communities) && ev.communities.length, "communities: add at least one");
  const seen = new Set(["other"]);
  const communities = ev.communities.map((c) => {
    need(/^[a-z0-9-]{1,40}$/.test(c.id || ""), `communities: invalid id "${c.id}" (use a-z, 0-9 and -)`);
    need(!seen.has(c.id), `communities: id "${c.id}" is reserved or used twice`);
    seen.add(c.id);
    need(text(c.name), `communities.${c.id}: name is required`);
    need(!c.color || /^#[0-9a-f]{6}$/i.test(c.color), `communities.${c.id}: color must look like #c2185b`);
    return { id: c.id, name: c.name, short: c.short || c.name, color: c.color || "#43439d" };
  });
  need(Array.isArray(ev.days) && ev.days.length, "days: add at least one");
  const days = ev.days.map((d, i) => {
    const ts = Date.parse(d.date + "T00:00:00Z");
    need(/^\d{4}-\d{2}-\d{2}$/.test(d.date || "") && !Number.isNaN(ts) && new Date(ts).toISOString().startsWith(d.date), `days: invalid date "${d.date}" (use YYYY-MM-DD)`);
    const list = d.slots || ev.slots;
    need(Array.isArray(list) && list.length, `${d.date}: no slots`);
    const ids = new Set();
    const slots = list.map((x) => {
      const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
      need(hm.test(x.from || "") && hm.test(x.to || ""), `${d.date}: slot times must look like 09:30`);
      const type = x.type || "open";
      need(Object.hasOwn(types, type), `${d.date} ${x.from}: unknown slot type "${type}"`);
      const id = `d${i + 1}_${x.from.replace(":", "")}`;
      need(!ids.has(id), `${d.date}: two slots start at ${x.from}`);
      ids.add(id);
      return { id, from: x.from, to: x.to, type };
    });
    return { id: `d${i + 1}`, date: d.date, slots };
  });
  return { title: ev.title, subtitle: ev.subtitle || "", organizer: String(ev.organizer || "the organizer"), communities, slotTypes: types, days, info: ev.info || [] };
}

let EVENT;
try { EVENT = loadEvent(EVENT_FILE); } catch (e) {
  console.error(`Cannot use ${EVENT_FILE}: ${e.message}`);
  process.exit(1);
}
const PAGE = Buffer.from(fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8")
  .replace('"__EVENT__"', () => JSON.stringify(EVENT).replace(/</g, "\\u003c")));
const SLOT_IDS = new Set(EVENT.days.flatMap((d) => d.slots.map((x) => x.id)));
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

// Admin session: a signed, expiring cookie. Changing ADMIN_TOKEN logs every device out.
const SESSION_DAYS = 30;
const sign = (exp) => crypto.createHmac("sha256", ADMIN_TOKEN).update("kubooth-admin:" + exp).digest("base64url");
function isAdmin(req) {
  const m = String(req.headers.cookie || "").match(/(?:^|;\s*)kubooth_admin=(\d+)\.([A-Za-z0-9_-]+)/);
  return !!m && Number(m[1]) > Date.now() && safeEq(m[2], sign(m[1]));
}
function sessionCookie(req, value, maxAge) {
  const https = TRUST_PROXY && req.headers["x-forwarded-proto"] === "https";
  return `kubooth_admin=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${https ? "; Secure" : ""}`;
}
const str = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);

function send(res, code, body, type = "application/json; charset=utf-8", extra = {}) {
  res.writeHead(code, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    ...extra,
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

// Simple per-IP limits over 10 minutes: 30 writes, 10 wrong admin codes.
const WINDOW = 10 * 60 * 1000;
const hits = new Map();
// Behind a proxy, only the last X-Forwarded-For address was added by that proxy; the others can be forged.
const clientIp = (req) => (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",").pop().trim()) || req.socket.remoteAddress || "";
const recent = (key) => (hits.get(key) || []).filter((t) => Date.now() - t < WINDOW);
const hit = (key) => { const a = recent(key); a.push(Date.now()); hits.set(key, a); return a.length; };
const limited = (req) => hit("write:" + clientIp(req)) > 30;
setInterval(() => { for (const k of hits.keys()) if (!recent(k).length) hits.delete(k); }, WINDOW).unref();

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
    if (req.method === "GET" && (p === "/" || p === "/index.html" || p === "/admin")) return send(res, 200, PAGE, "text/html; charset=utf-8");
    if (req.method === "GET" && p === "/healthz") return send(res, 200, { ok: true });
    if (req.method === "GET" && p === "/api/state") return send(res, 200, publicState(isAdmin(req)));

    if (req.method === "POST" && p === "/api/login") {
      const key = "login:" + clientIp(req);
      if (recent(key).length >= 10) return send(res, 429, { error: "too many attempts" });
      const b = await readBody(req);
      if (!safeEq(sha(str(b.code, 200)), sha(ADMIN_TOKEN))) { hit(key); return send(res, 401, { error: "wrong code" }); }
      const exp = Date.now() + SESSION_DAYS * 86400000;
      return send(res, 200, { ok: true }, undefined, { "Set-Cookie": sessionCookie(req, exp + "." + sign(String(exp)), SESSION_DAYS * 86400) });
    }
    if (req.method === "POST" && p === "/api/logout") return send(res, 200, { ok: true }, undefined, { "Set-Cookie": sessionCookie(req, "", 0) });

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
