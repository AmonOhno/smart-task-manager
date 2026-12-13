const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { parseMeetings } = require("./scheduler");

function setup({ start = false } = {}) {
  let handler;
  const registrations = [];
  const context = {
    __dirname,
    URL, Buffer,
    console: { log() {}, error() {} },
    require(name) {
      if (name === "http") return { createServer(callback) {
        handler = callback;
        return { listen(port, host, callback) { assert.equal(host, "127.0.0.1"); if (start) queueMicrotask(callback); } };
      } };
      if (name === "./scheduler") return {
        parseMeetings,
        createQueue: () => async (meetings) => {
          registrations.push(meetings);
          return { results: meetings.map((meeting) => ({ title: meeting.title, status: "created" })), cleanup: { deleted: 0, errors: [] } };
        },
      };
      return require(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "server.js"), "utf8"), context);
  async function request({ origin = "http://localhost:49849", host = "localhost:49849", body, method = "POST", url = "/api/schedule-meetings", headers = {} } = {}) {
    const req = new EventEmitter();
    Object.assign(req, { url, method, headers: { host, origin, "content-type": "application/json", ...headers }, socket: { remoteAddress: "127.0.0.1" }, setEncoding() {} });
    let status;
    let output;
    const setHeaders = {};
    const res = { setHeader(name, value) { setHeaders[name] = value; }, removeHeader() {}, writeHead(code) { status = code; }, end(value) { output = value; } };
    const pending = handler(req, res);
    req.emit("data", typeof body === "string" ? body : JSON.stringify(body || {}));
    req.emit("end");
    await pending;
    let data = null;
    try { data = output ? JSON.parse(output) : null; } catch { data = output; }
    return { status, data, setHeaders };
  }
  return { request, registrations };
}

test("server startup queues cleanup without registering a meeting", async () => {
  const { registrations } = setup({ start: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].length, 0);
});

test("scheduler endpoint denies foreign origins and hostnames", async () => {
  const { request, registrations } = setup();
  assert.equal((await request({ origin: "https://foreign.example" })).status, 403);
  assert.equal((await request({ host: "foreign.example" })).status, 403);
  assert.equal((await request({ method: "GET" })).status, 405);
  assert.equal(registrations.length, 0);
});

test("scheduler endpoint validates all input before invoking scheduler", async () => {
  const { request, registrations } = setup();
  assert.equal((await request({ body: "invalid JSON" })).status, 400);
  assert.equal((await request({ body: { date: "2099-01-02", content: "bad input" } })).status, 400);
  assert.equal((await request({ body: "x".repeat(100001) })).status, 400);
  assert.equal(registrations.length, 0);
  const result = await request({ body: { date: "2099-01-02", content: "- 10:00 会議 [Meet](https://example.com)" } });
  assert.equal(result.status, 200);
  assert.equal(result.data.results[0].status, "created");
  assert.equal(registrations.length, 1);
});

test("every route rejects foreign hosts/origins (DNS rebinding, cross-site) and sends no CORS headers", async () => {
  const { request } = setup();
  for (const url of ["/api/tasks", "/api/notes", "/api/memo", "/", "/api/inbox/status"]) {
    assert.equal((await request({ url, method: "GET", host: "evil.example:49849", origin: undefined })).status, 403, url);
    assert.equal((await request({ url, method: "GET", origin: "https://evil.example" })).status, 403, url);
    assert.equal((await request({ url, method: "GET", origin: undefined, headers: { "sec-fetch-site": "cross-site" } })).status, 403, url);
  }
  const ok = await request({ url: "/api/inbox/status", method: "GET", origin: undefined });
  assert.equal(ok.status, 200);
  assert.equal(ok.setHeaders["Access-Control-Allow-Origin"], undefined);
});
