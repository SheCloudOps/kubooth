// Copyright 2026 Ahlem Jaouadi
// SPDX-License-Identifier: Apache-2.0
// Run with: node --test
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CODE = "test-admin-code-123";
let port = 18080;

async function start(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kubooth-"));
  const p = ++port;
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(p), DATA_DIR: dir, ADMIN_TOKEN: CODE, ...env },
  });
  let err = "";
  child.stderr.on("data", (c) => (err += c));
  const exited = new Promise((r) => child.on("exit", r));
  t.after(async () => { child.kill(); await exited; fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${p}`;
  const call = (method, url, body, headers = {}) =>
    fetch(base + url, { method, headers: { "Content-Type": "application/json", ...headers }, body: body && JSON.stringify(body) });
  const ready = async () => {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/healthz")).ok) return; } catch (_) {} await new Promise((r) => setTimeout(r, 50)); }
    throw new Error("server did not start: " + err);
  };
  return { call, ready, exited, stderr: () => err, dir };
}
const login = async (s, code = CODE, h) => s.call("POST", "/api/login", { code }, h);
const cookieOf = (r) => r.headers.get("set-cookie").split(";")[0];
const entry = { name: "Ada", community: "community-a", slots: ["d1_0800"], email: "ada@example.com" };

test("volunteers can sign up, and only their edit token removes the entry", async (t) => {
  const s = await start(t); await s.ready();
  const r = await s.call("POST", "/api/entries", entry);
  assert.equal(r.status, 201);
  const { id, editToken } = await r.json();
  assert.equal((await s.call("DELETE", "/api/entries/" + id)).status, 403);
  assert.equal((await s.call("DELETE", "/api/entries/" + id, null, { "X-Edit-Token": editToken })).status, 200);
});

test("unknown slots are refused", async (t) => {
  const s = await start(t); await s.ready();
  assert.equal((await s.call("POST", "/api/entries", { ...entry, slots: ["d9_0000"] })).status, 400);
});

test("emails and admin actions need an admin session, on any device", async (t) => {
  const s = await start(t); await s.ready();
  const { id } = await (await s.call("POST", "/api/entries", entry)).json();
  const pub = await (await s.call("GET", "/api/state")).json();
  assert.equal(pub.admin, false);
  assert.ok(!JSON.stringify(pub).includes("ada@example.com"));
  assert.ok(!JSON.stringify(pub).includes("editHash"));

  const laptop = await login(s), phone = await login(s);
  assert.match(laptop.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  for (const r of [laptop, phone]) {
    const st = await (await s.call("GET", "/api/state", null, { Cookie: cookieOf(r) })).json();
    assert.equal(st.admin, true);
    assert.equal(st.contacts[id], "ada@example.com");
  }
  assert.equal((await s.call("PATCH", "/api/entries/" + id, { badge: "ok" })).status, 403);
  assert.equal((await s.call("PATCH", "/api/entries/" + id, { badge: "ok" }, { Cookie: cookieOf(phone) })).status, 200);
});

test("forged or expired sessions are refused", async (t) => {
  const s = await start(t); await s.ready();
  const [, sig] = cookieOf(await login(s)).split(".");
  for (const c of [`kubooth_admin=${Date.now() + 9e9}.${sig}`, `kubooth_admin=1.${sig}`, "kubooth_admin=x"]) {
    assert.equal((await (await s.call("GET", "/api/state", null, { Cookie: c })).json()).admin, false);
  }
});

test("wrong codes are limited, and forged proxy addresses do not help", async (t) => {
  const s = await start(t, { TRUST_PROXY: "true" }); await s.ready();
  for (let i = 0; i < 10; i++) assert.equal((await login(s, "wrong", { "X-Forwarded-For": `1.1.1.${i}, 9.9.9.9` })).status, 401);
  assert.equal((await login(s, CODE, { "X-Forwarded-For": "2.2.2.2, 9.9.9.9" })).status, 429);
  const r = await login(s, CODE, { "X-Forwarded-For": "8.8.8.8", "X-Forwarded-Proto": "https" });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("set-cookie"), /Secure/);
});

test("the page contains the event, safely escaped", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kubooth-ev-"));
  const ev = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "event.json"), "utf8"));
  ev.title = "Test </script><b>$& booth";
  fs.writeFileSync(path.join(dir, "e.json"), JSON.stringify(ev));
  const s = await start(t, { EVENT_FILE: path.join(dir, "e.json") }); await s.ready();
  const html = await (await s.call("GET", "/")).text();
  assert.ok(!html.includes("__EVENT__"));
  assert.ok(html.includes("Test \\u003c/script>\\u003cb>$& booth"));
  fs.rmSync(dir, { recursive: true });
});

test("the Paris example is valid", async (t) => {
  const s = await start(t, { EVENT_FILE: path.join(__dirname, "..", "examples", "cloud-native-ai-summit-paris-2026.json") });
  await s.ready();
  assert.equal((await s.call("POST", "/api/entries", { ...entry, community: "wibd", slots: ["d1_0730", "d3_1700"] })).status, 201);
});

test("a mistake in event.json stops the server with a clear message", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kubooth-ev-"));
  const ev = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "event.json"), "utf8"));
  ev.days[0].date = "2027-02-31";
  fs.writeFileSync(path.join(dir, "e.json"), JSON.stringify(ev));
  const s = await start(t, { EVENT_FILE: path.join(dir, "e.json") });
  assert.equal(await s.exited, 1);
  assert.match(s.stderr(), /invalid date "2027-02-31"/);
  fs.rmSync(dir, { recursive: true });
});
