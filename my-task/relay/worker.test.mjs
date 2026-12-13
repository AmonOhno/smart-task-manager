import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import worker from "./src/worker.mjs";

const require = createRequire(import.meta.url);
const E2E = require("./public/e2e-crypto.js");
const BASE = "https://relay.example";
const PAIRING_CODE = "test-pairing-code-0123456789";

function createKV() {
  const store = new Map();
  return {
    store,
    async get(key, type) { const e = store.get(key); if (!e) return null; return type === "json" ? JSON.parse(e.value) : e.value; },
    async put(key, value, options = {}) { store.set(key, { value: String(value), metadata: options.metadata, ttl: options.expirationTtl }); },
    async delete(key) { store.delete(key); },
    async list({ prefix = "" } = {}) { return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name, metadata: store.get(name).metadata })), list_complete: true }; },
  };
}

async function setup() {
  const env = { RELAY: createKV(), PAIRING_CODE };
  const call = (path, init = {}) => worker.fetch(new Request(`${BASE}${path}`, init), env);
  const pair = (device, keys, code = PAIRING_CODE) => call("/v1/pair", { method: "POST", body: JSON.stringify({ device, code, keys: keys.publicKeys }) });
  const signed = async (device, keys, method, path, { body, now, headers = {} } = {}) => {
    const sig = await E2E.signRequest({ signPrivate: keys.signPrivate, device, method, pathWithQuery: path, now });
    return call(path, { method, body, headers: { ...sig, ...headers } });
  };
  const work = await E2E.generateDeviceKeys();
  const personal = await E2E.generateDeviceKeys();
  return { env, call, pair, signed, work, personal };
}

test("pairing: requires code, one registration per device slot, locks after repeated failures", async () => {
  const { env, pair, work, personal } = await setup();
  assert.equal((await pair("work", work, "wrong")).status, 401);
  assert.equal((await pair("admin", work)).status, 400);
  assert.equal((await pair("work", work)).status, 200);
  assert.equal((await pair("work", personal)).status, 409);
  assert.equal(JSON.parse(env.RELAY.store.get("device:work").value).sign.x, work.publicKeys.sign.x);
  for (let i = 0; i < 10; i++) await pair("personal", personal, "wrong");
  assert.equal((await pair("personal", personal)).status, 429);
});

test("pairing is disabled when PAIRING_CODE is missing or too short", async () => {
  const { env, pair, work } = await setup();
  env.PAIRING_CODE = "short";
  assert.equal((await pair("work", work)).status, 503);
});

test("only signed requests from paired devices are accepted", async () => {
  const { call, pair, signed, work, personal } = await setup();
  await pair("work", work);
  await pair("personal", personal);
  assert.equal((await call("/v1/messages")).status, 401);
  assert.equal((await signed("work", work, "GET", "/v1/messages")).status, 200);
  // 別デバイスの鍵で署名 / 名乗り詐称
  assert.equal((await signed("work", personal, "GET", "/v1/messages")).status, 401);
  const outsider = await E2E.generateDeviceKeys();
  assert.equal((await signed("personal", outsider, "GET", "/v1/messages")).status, 401);
  // 時刻ずれ
  assert.equal((await signed("work", work, "GET", "/v1/messages", { now: Date.now() - 10 * 60 * 1000 })).status, 401);
  // パス改ざん（署名したパスと異なる）
  const sig = await E2E.signRequest({ signPrivate: work.signPrivate, device: "work", method: "GET", pathWithQuery: "/v1/peer" });
  assert.equal((await call("/v1/messages", { headers: sig })).status, 401);
});

test("POST replay is rejected", async () => {
  const { call, pair, work, personal } = await setup();
  await pair("work", work);
  await pair("personal", personal);
  const headers = await E2E.signRequest({ signPrivate: work.signPrivate, device: "work", method: "POST", pathWithQuery: "/v1/messages" });
  assert.equal((await call("/v1/messages", { method: "POST", headers, body: "{}" })).status, 200);
  assert.equal((await call("/v1/messages", { method: "POST", headers, body: "{}" })).status, 401);
});

test("messages go to the peer only; each device can read and delete only its own inbox", async () => {
  const { env, pair, signed, work, personal } = await setup();
  await pair("work", work);
  assert.equal((await signed("work", work, "POST", "/v1/messages", { body: "{}" })).status, 409); // 相手未登録
  await pair("personal", personal);
  const sent = await (await signed("personal", personal, "POST", "/v1/messages", { body: '{"ct":"x"}' })).json();
  assert.ok(env.RELAY.store.has(`msg:work:${sent.id}`));
  assert.ok(env.RELAY.store.get(`msg:work:${sent.id}`).ttl > 0);

  assert.deepEqual((await (await signed("personal", personal, "GET", "/v1/messages")).json()).messages, []);
  assert.equal((await signed("personal", personal, "GET", `/v1/messages/${sent.id}`)).status, 404);
  await signed("personal", personal, "POST", `/v1/messages/${sent.id}/delete`, { body: "{}" });
  assert.ok(env.RELAY.store.has(`msg:work:${sent.id}`));

  const list = await (await signed("work", work, "GET", "/v1/messages")).json();
  assert.equal(list.messages[0].id, sent.id);
  assert.equal(await (await signed("work", work, "GET", `/v1/messages/${sent.id}`)).text(), '{"ct":"x"}');
  await signed("work", work, "POST", `/v1/messages/${sent.id}/delete`, { body: "{}" });
  assert.equal(env.RELAY.store.has(`msg:work:${sent.id}`), false);

  const peer = await (await signed("work", work, "GET", "/v1/peer")).json();
  assert.ok(E2E.samePublicKeys(peer.keys, personal.publicKeys));
});

test("size and count limits", async () => {
  const { env, pair, signed, work, personal } = await setup();
  await pair("work", work);
  await pair("personal", personal);
  const big = `{"x":"${"a".repeat(12 * 1024 * 1024)}"}`;
  assert.equal((await signed("personal", personal, "POST", "/v1/messages", { body: big })).status, 413);
  assert.equal((await signed("personal", personal, "POST", "/v1/messages", { body: "not json" })).status, 413);
  for (let i = 0; i < 100; i++) await env.RELAY.put(`msg:work:${String(i).padStart(15, "0")}-0000000000000000`, "{}");
  assert.equal((await signed("personal", personal, "POST", "/v1/messages", { body: "{}" })).status, 507);
});

test("non-API paths fall through to static assets", async () => {
  const env = { RELAY: createKV(), PAIRING_CODE, ASSETS: { fetch: async () => new Response("asset") } };
  const response = await worker.fetch(new Request(`${BASE}/index.html`), env);
  assert.equal(await response.text(), "asset");
});
