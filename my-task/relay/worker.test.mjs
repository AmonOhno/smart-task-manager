import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import worker from "./src/worker.mjs";

const require = createRequire(import.meta.url);
const E2E = require("./public/e2e-crypto.js");
const Files = require("./public/inbox-files.js");
const BASE = "https://relay.example";
const RP_ID = "relay.example";
const PAIRING_CODE = "test-pairing-code-0123456789";

// --- インメモリ KV ---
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

// --- テスト用ソフトウェア認証器（Windows Hello の代わり） ---
function cbor(value) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
    const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
  };
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === "string") { const b = Buffer.from(value); return Buffer.concat([head(3, b.length), b]); }
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  throw new Error("unsupported");
}

function createAuthenticator({ alg = "ES256", rpId = RP_ID, origin = BASE, flags = 0x05 } = {}) {
  const pair = alg === "ES256" ? crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }) : crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const cose = alg === "ES256"
    ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]])
    : new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, "base64url")], [-2, Buffer.from(jwk.e, "base64url")]]);
  const credentialId = crypto.randomBytes(16);
  let counter = 0;
  const rpIdHash = crypto.createHash("sha256").update(rpId).digest();
  const clientData = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin }));
  const authData = (extra = Buffer.alloc(0), extraFlags = 0) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++counter);
    return Buffer.concat([rpIdHash, Buffer.from([flags | extraFlags]), count, extra]);
  };
  return {
    id: credentialId.toString("base64url"),
    create(options) {
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(credentialId.length);
      const attested = Buffer.concat([Buffer.alloc(16), idLength, credentialId, cbor(cose)]);
      const attestationObject = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData(attested, 0x40)]]));
      return { id: credentialId.toString("base64url"), response: { clientDataJSON: clientData("webauthn.create", options.challenge).toString("base64url"), attestationObject: attestationObject.toString("base64url") } };
    },
    get(options) {
      const data = authData();
      const cd = clientData("webauthn.get", options.challenge);
      const signature = crypto.sign("sha256", Buffer.concat([data, crypto.createHash("sha256").update(cd).digest()]), pair.privateKey);
      return { id: credentialId.toString("base64url"), response: { clientDataJSON: cd.toString("base64url"), authenticatorData: data.toString("base64url"), signature: signature.toString("base64url") } };
    },
  };
}

// --- テスト環境 ---
async function setup() {
  const env = { RELAY: createKV(), PAIRING_CODE };
  const call = (path, init = {}) => worker.fetch(new Request(`${BASE}${path}`, init), env);
  const post = (path, data) => call(path, { method: "POST", body: JSON.stringify(data) });
  const signed = async (device, keys, method, path, { body, now, session, headers = {} } = {}) => {
    const sig = await E2E.signRequest({ signPrivate: keys.signPrivate, device, method, pathWithQuery: path, now });
    return call(path, { method, body, headers: { ...sig, ...(session ? { "X-DN-Session": session } : {}), ...headers } });
  };
  const work = await E2E.generateDeviceKeys();
  const personal = await E2E.generateDeviceKeys();
  const hello = createAuthenticator();

  async function pairWork(authenticator = hello, keys = work, code = PAIRING_CODE) {
    const options = await post("/v1/pair/options", { device: "work", code });
    if (options.status !== 200) return options;
    return post("/v1/pair", { device: "work", code, keys: keys.publicKeys, credential: authenticator.create(await options.json()) });
  }
  const pairPersonal = (code = PAIRING_CODE) => post("/v1/pair", { device: "personal", code, keys: personal.publicKeys });

  async function login(authenticator = hello) {
    const options = await (await signed("work", work, "POST", "/v1/auth/options", { body: "{}" })).json();
    return signed("work", work, "POST", "/v1/auth/verify", { body: JSON.stringify({ credential: authenticator.get(options) }) });
  }
  async function session(authenticator = hello) {
    const response = await login(authenticator);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).token;
  }
  async function sendFromPersonal(payload) {
    const peer = (await (await signed("personal", personal, "GET", "/v1/peer")).json()).keys;
    const envelope = await E2E.encryptMessage({ payload, from: "personal", recipientKeys: peer, senderSignPrivate: personal.signPrivate });
    return signed("personal", personal, "POST", "/v1/messages", { body: JSON.stringify(envelope) });
  }
  return { env, call, post, signed, work, personal, hello, pairWork, pairPersonal, login, session, sendFromPersonal };
}

async function paired() {
  const ctx = await setup();
  assert.equal((await ctx.pairWork()).status, 200);
  assert.equal((await ctx.pairPersonal()).status, 200);
  return ctx;
}

test("personal → work end to end: relay stores only ciphertext; work decrypts after Windows Hello", async () => {
  const ctx = await paired();
  const secret = "週明けに見積もり確認 SECRET-MEMO";
  assert.equal((await ctx.sendFromPersonal({ text: secret, files: [{ name: "a.txt", type: "text/plain", data: Buffer.from("hello").toString("base64") }] })).status, 200);
  const [[key, stored]] = [...ctx.env.RELAY.store].filter(([k]) => k.startsWith("msg:work:"));
  assert.ok(!stored.value.includes("SECRET-MEMO"));
  assert.ok(stored.ttl > 0);

  // セッションなしでは一覧も取得もできない
  assert.equal((await ctx.signed("work", ctx.work, "GET", "/v1/messages")).status, 401);
  const id = key.slice("msg:work:".length);
  assert.equal((await ctx.signed("work", ctx.work, "GET", `/v1/messages/${id}`)).status, 401);

  const session = await ctx.session();
  const list = await (await ctx.signed("work", ctx.work, "GET", "/v1/messages", { session })).json();
  assert.equal(list.messages[0].id, id);
  const envelope = await (await ctx.signed("work", ctx.work, "GET", `/v1/messages/${id}`, { session })).text();
  const peer = (await (await ctx.signed("work", ctx.work, "GET", "/v1/peer")).json()).keys;
  const { payload } = await E2E.decryptMessage({ envelope, me: "work", recipientEncPrivate: ctx.work.encPrivate, senderKeys: peer });
  assert.equal(payload.text, secret);
  assert.equal(Buffer.from(payload.files[0].data, "base64").toString(), "hello");
  assert.equal((await ctx.signed("work", ctx.work, "POST", `/v1/messages/${id}/delete`, { body: "{}", session })).status, 200);
  assert.equal(ctx.env.RELAY.store.has(key), false);
});

test("Windows Hello with RS256 (common on Windows TPM) also works", async () => {
  const ctx = await setup();
  const rsa = createAuthenticator({ alg: "RS256" });
  assert.equal((await ctx.pairWork(rsa)).status, 200);
  assert.equal((await ctx.login(rsa)).status, 200);
});

test("one-way only: work cannot send, personal cannot read or authenticate", async () => {
  const ctx = await paired();
  assert.equal((await ctx.signed("work", ctx.work, "POST", "/v1/messages", { body: "{}" })).status, 403);
  assert.equal((await ctx.signed("personal", ctx.personal, "GET", "/v1/messages")).status, 403);
  assert.equal((await ctx.signed("personal", ctx.personal, "POST", "/v1/auth/options", { body: "{}" })).status, 403);
  // 業務PCのセッショントークンを私用デバイスが使っても読めない
  const session = await ctx.session();
  assert.equal((await ctx.signed("personal", ctx.personal, "GET", "/v1/messages", { session })).status, 403);
});

test("session is required, expires-style random token, and cannot be forged", async () => {
  const ctx = await paired();
  assert.equal((await ctx.signed("work", ctx.work, "GET", "/v1/messages", { session: "0".repeat(64) })).status, 401);
  assert.equal((await ctx.signed("work", ctx.work, "GET", "/v1/messages", { session: "not-a-token" })).status, 401);
  const session = await ctx.session();
  const [sessionKey] = [...ctx.env.RELAY.store.keys()].filter((k) => k.startsWith("session:"));
  assert.ok(!sessionKey.includes(session), "トークンはハッシュで保存");
  assert.equal(ctx.env.RELAY.store.get(sessionKey).ttl, 600);
  // 署名がなければセッションだけでは読めない
  assert.equal((await ctx.call("/v1/messages", { headers: { "X-DN-Session": session } })).status, 401);
});

test("Windows Hello verification rejects impostors, wrong origin/RP, missing UV, and replayed challenges", async () => {
  const ctx = await paired();
  // 別の認証器
  assert.equal((await ctx.login(createAuthenticator())).status, 401);
  // チャレンジの再利用
  const options = await (await ctx.signed("work", ctx.work, "POST", "/v1/auth/options", { body: "{}" })).json();
  const assertion = ctx.hello.get(options);
  assert.equal((await ctx.signed("work", ctx.work, "POST", "/v1/auth/verify", { body: JSON.stringify({ credential: assertion }) })).status, 200);
  assert.equal((await ctx.signed("work", ctx.work, "POST", "/v1/auth/verify", { body: JSON.stringify({ credential: assertion }) })).status, 400);

  for (const bad of [createAuthenticator({ origin: "https://evil.example" }), createAuthenticator({ rpId: "evil.example" }), createAuthenticator({ flags: 0x01 })]) {
    const fresh = await setup();
    assert.equal((await fresh.pairWork(bad)).status, 400);
    assert.equal(fresh.env.RELAY.store.has("device:work"), false);
  }
});

test("pairing: code required, one registration per slot, work requires Windows Hello, lockout", async () => {
  const ctx = await setup();
  assert.equal((await ctx.pairWork(ctx.hello, ctx.work, "wrong")).status, 401);
  // 業務PCは WebAuthn なしでは登録できない
  assert.equal((await ctx.post("/v1/pair", { device: "work", code: PAIRING_CODE, keys: ctx.work.publicKeys })).status, 400);
  assert.equal((await ctx.post("/v1/pair/options", { device: "personal", code: PAIRING_CODE })).status, 400);
  assert.equal((await ctx.pairWork()).status, 200);
  assert.equal((await ctx.pairWork(createAuthenticator(), ctx.personal)).status, 409);
  assert.equal((await ctx.pairPersonal()).status, 200);
  assert.equal((await ctx.pairPersonal()).status, 409);
  const fresh = await setup();
  for (let i = 0; i < 10; i++) await fresh.pairPersonal("wrong");
  assert.equal((await fresh.pairPersonal()).status, 429);
});

test("pairing is disabled when PAIRING_CODE is missing or too short", async () => {
  const ctx = await setup();
  ctx.env.PAIRING_CODE = "short";
  assert.equal((await ctx.pairPersonal()).status, 503);
});

test("request signatures: unknown keys, spoofed device, clock skew, path tampering and POST replay are rejected", async () => {
  const ctx = await paired();
  assert.equal((await ctx.call("/v1/peer")).status, 401);
  assert.equal((await ctx.signed("work", ctx.personal, "GET", "/v1/peer")).status, 401);
  assert.equal((await ctx.signed("personal", await E2E.generateDeviceKeys(), "GET", "/v1/peer")).status, 401);
  assert.equal((await ctx.signed("personal", ctx.personal, "GET", "/v1/peer", { now: Date.now() - 10 * 60 * 1000 })).status, 401);
  const sig = await E2E.signRequest({ signPrivate: ctx.personal.signPrivate, device: "personal", method: "GET", pathWithQuery: "/v1/peer" });
  assert.equal((await ctx.call("/v1/messages", { headers: sig })).status, 401);
  const post = await E2E.signRequest({ signPrivate: ctx.personal.signPrivate, device: "personal", method: "POST", pathWithQuery: "/v1/messages" });
  assert.equal((await ctx.call("/v1/messages", { method: "POST", headers: post, body: "{}" })).status, 200);
  assert.equal((await ctx.call("/v1/messages", { method: "POST", headers: post, body: "{}" })).status, 401);
  // /v1/peer は公開鍵のみ返す（WebAuthn 情報は含めない）
  const peer = await (await ctx.signed("personal", ctx.personal, "GET", "/v1/peer")).json();
  assert.deepEqual(Object.keys(peer.keys).sort(), ["enc", "sign"]);
});

test("tampered or forged envelopes fail decryption on the work PC", async () => {
  const ctx = await paired();
  const peer = ctx.personal.publicKeys;
  const envelope = await E2E.encryptMessage({ payload: { text: "正規" }, from: "personal", recipientKeys: ctx.work.publicKeys, senderSignPrivate: ctx.personal.signPrivate });
  const tampered = { ...envelope, ct: Buffer.from(Buffer.from(envelope.ct, "base64").map((b, i) => (i === 0 ? b ^ 1 : b))).toString("base64") };
  await assert.rejects(E2E.decryptMessage({ envelope: tampered, me: "work", recipientEncPrivate: ctx.work.encPrivate, senderKeys: peer }), /署名/);
  const attacker = await E2E.generateDeviceKeys();
  const forged = await E2E.encryptMessage({ payload: { text: "偽物" }, from: "personal", recipientKeys: ctx.work.publicKeys, senderSignPrivate: attacker.signPrivate });
  await assert.rejects(E2E.decryptMessage({ envelope: forged, me: "work", recipientEncPrivate: ctx.work.encPrivate, senderKeys: peer }), /署名/);
  const ok = await E2E.decryptMessage({ envelope, me: "work", recipientEncPrivate: ctx.work.encPrivate, senderKeys: peer });
  assert.equal(ok.payload.text, "正規");
});

test("size and count limits", async () => {
  const ctx = await paired();
  const big = `{"x":"${"a".repeat(12 * 1024 * 1024)}"}`;
  assert.equal((await ctx.signed("personal", ctx.personal, "POST", "/v1/messages", { body: big })).status, 413);
  assert.equal((await ctx.signed("personal", ctx.personal, "POST", "/v1/messages", { body: "not json" })).status, 413);
  for (let i = 0; i < 100; i++) await ctx.env.RELAY.put(`msg:work:${String(i).padStart(15, "0")}-0000000000000000`, "{}");
  assert.equal((await ctx.signed("personal", ctx.personal, "POST", "/v1/messages", { body: "{}" })).status, 507);
});

test("non-API paths fall through to static assets", async () => {
  const env = { RELAY: createKV(), PAIRING_CODE, ASSETS: { fetch: async () => new Response("asset") } };
  assert.equal(await (await worker.fetch(new Request(`${BASE}/work.html`), env)).text(), "asset");
});

test("saved file names are safe on Windows and never collide with memo.md", () => {
  assert.equal(Files.sanitizeFileName("C:\\Users\\x\\report.pdf"), "report.pdf");
  assert.equal(Files.sanitizeFileName("../../etc/passwd"), "passwd");
  assert.equal(Files.sanitizeFileName("..."), "attachment");
  assert.equal(Files.sanitizeFileName('a<b>:"c|?*.txt'), "a_b___c___.txt");
  assert.equal(Files.sanitizeFileName("CON.txt"), "_CON.txt");
  assert.equal(Files.sanitizeFileName("nul"), "_nul");
  assert.deepEqual(Files.attachmentNames(["memo.md", "a.txt", "A.txt", "../a.txt"]), ["memo (2).md", "a.txt", "A (2).txt", "a (3).txt"]);
  assert.match(Files.folderName("2026-12-13T00:30:15.000Z", "000001765000000000-1a2b3c4d5e6f7a8b"), /^\d{4}-\d{2}-\d{2}_\d{6}_5e6f7a8b$/);
  const md = Files.memoMarkdown({ text: "本文", createdAt: "2026-12-13T00:00:00Z", receivedAt: "2026-12-14T00:00:00Z", attachments: ["a.txt"] });
  assert.match(md, /^# 私用デバイスからのメモ/);
  assert.match(md, /- 添付: a\.txt/);
  assert.match(md, /本文\n$/);
});
