const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createInbox, sanitizeFileName } = require("./inbox-server");
const E2E = require("../relay/public/e2e-crypto.js");

const PORT = 49849;
const ORIGIN = `http://localhost:${PORT}`;
const RELAY_URL = "https://relay.example";
const PAIRING_CODE = "test-pairing-code-0123456789";

// --- テスト用ソフトウェア認証器（WebAuthn） ---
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

function createAuthenticator({ rpId = "localhost", origin = ORIGIN, flags = 0x05 } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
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
      const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]);
      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(credentialId.length);
      const attested = Buffer.concat([Buffer.alloc(16), idLength, credentialId, cbor(cose)]);
      const attestationObject = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData(attested, 0x40)]]));
      return { id: credentialId.toString("base64url"), response: { clientDataJSON: clientData("webauthn.create", options.challenge).toString("base64url"), attestationObject: attestationObject.toString("base64url") } };
    },
    get(options) {
      const data = authData();
      const cd = clientData("webauthn.get", options.challenge);
      const signature = crypto.sign("sha256", Buffer.concat([data, crypto.createHash("sha256").update(cd).digest()]), privateKey);
      return { id: credentialId.toString("base64url"), response: { clientDataJSON: cd.toString("base64url"), authenticatorData: data.toString("base64url"), signature: signature.toString("base64url") } };
    },
  };
}

// --- 中継サーバー（実際の Worker をインプロセスで動かす） ---
function createKV() {
  const store = new Map();
  return {
    store,
    async get(key, type) { const entry = store.get(key); if (!entry) return null; return type === "json" ? JSON.parse(entry.value) : entry.value; },
    async put(key, value, options = {}) { store.set(key, { value: String(value), metadata: options.metadata }); },
    async delete(key) { store.delete(key); },
    async list({ prefix = "" } = {}) { return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name, metadata: store.get(name).metadata })), list_complete: true }; },
  };
}

async function createRelay() {
  const { default: worker } = await import("../relay/src/worker.mjs");
  const env = { RELAY: createKV(), PAIRING_CODE };
  const fetch = (url, init) => worker.fetch(new Request(url, init), env);
  return { env, fetch };
}

// 私用デバイス（ブラウザ側と同じ e2e-crypto.js を Node で使う）
async function createPersonal(relay) {
  const keys = await E2E.generateDeviceKeys();
  const call = async (method, pathWithQuery, body) => {
    const headers = await E2E.signRequest({ signPrivate: keys.signPrivate, device: "personal", method, pathWithQuery });
    const response = await relay.fetch(`${RELAY_URL}${pathWithQuery}`, { method, headers: { ...headers, "Content-Type": "application/json" }, body });
    return { status: response.status, text: await response.text() };
  };
  return {
    keys,
    async pair() {
      const response = await relay.fetch(`${RELAY_URL}/v1/pair`, { method: "POST", body: JSON.stringify({ device: "personal", code: PAIRING_CODE, keys: keys.publicKeys }) });
      assert.equal(response.status, 200);
    },
    call,
    async send(payload) {
      const peer = JSON.parse((await call("GET", "/v1/peer")).text).keys;
      const envelope = await E2E.encryptMessage({ payload, from: "personal", recipientKeys: peer, senderSignPrivate: keys.signPrivate });
      return call("POST", "/v1/messages", JSON.stringify(envelope));
    },
    async receive() {
      const peer = JSON.parse((await call("GET", "/v1/peer")).text).keys;
      const { messages } = JSON.parse((await call("GET", "/v1/messages")).text);
      return Promise.all(messages.map(async ({ id }) => E2E.decryptMessage({ envelope: (await call("GET", `/v1/messages/${id}`)).text, me: "personal", recipientEncPrivate: keys.encPrivate, senderKeys: peer })));
    },
  };
}

// --- 業務PC側サーバーへの HTTP リクエストのモック ---
function setup({ relay } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-test-"));
  const logs = [];
  const inbox = createInbox({ dir, port: PORT, env: {}, log: (line) => logs.push(line), fetch: relay?.fetch });
  let cookie = "";
  async function request(pathname, { method = "POST", body, headers = {}, remote = "127.0.0.1", raw } = {}) {
    const req = new EventEmitter();
    Object.assign(req, {
      method, url: pathname, socket: { remoteAddress: remote }, setEncoding() {},
      headers: { host: `localhost:${PORT}`, origin: ORIGIN, "content-type": "application/json", cookie, ...headers },
    });
    let status; let resHeaders = {}; let output;
    const res = { headersSent: false, writeHead(code, h = {}) { status = code; resHeaders = h; this.headersSent = true; }, end(value) { output = value; } };
    const pending = inbox.handle(req, res, pathname);
    if (method === "POST") req.emit("data", raw ?? JSON.stringify(body || {}));
    req.emit("end");
    await pending;
    if (resHeaders["Set-Cookie"]) cookie = resHeaders["Set-Cookie"].split(";")[0];
    const isJson = (resHeaders["Content-Type"] || "").startsWith("application/json");
    return { status, headers: resHeaders, data: isJson ? JSON.parse(output) : output };
  }
  return { inbox, dir, logs, request, clearCookie: () => { cookie = ""; } };
}

async function registerAndLogin(ctx, authenticator = createAuthenticator()) {
  const options = await ctx.request("/api/inbox/register/options", { body: { setupCode: ctx.inbox.getSetupCode() } });
  assert.equal(options.status, 200);
  const verify = await ctx.request("/api/inbox/register/verify", { body: { credential: authenticator.create(options.data), label: "テストPC" } });
  assert.equal(verify.status, 200, JSON.stringify(verify.data));
  return authenticator;
}

async function pairedSetup() {
  const relay = await createRelay();
  const ctx = setup({ relay });
  await registerAndLogin(ctx);
  const paired = await ctx.request("/api/inbox/relay/pair", { body: { relayUrl: `${RELAY_URL}/ignored/path`, pairingCode: PAIRING_CODE } });
  assert.equal(paired.status, 200, JSON.stringify(paired.data));
  const personal = await createPersonal(relay);
  await personal.pair();
  return { relay, ctx, personal };
}

test("personal → work: encrypted via relay, received only after device auth, relay holds only ciphertext", async () => {
  const { relay, ctx, personal } = await pairedSetup();
  const secret = "週明けに見積もり確認 SECRET-MEMO";
  const sent = await personal.send({ text: secret, files: [{ name: "../../evil<>.txt", type: "text/plain", data: Buffer.from("hello").toString("base64") }] });
  assert.equal(sent.status, 200, sent.text);

  // 中継サーバー上は暗号文のみ
  const stored = [...relay.env.RELAY.store].filter(([key]) => key.startsWith("msg:work:"));
  assert.equal(stored.length, 1);
  assert.ok(!stored[0][1].value.includes("SECRET-MEMO"));
  assert.ok(!stored[0][1].value.includes(Buffer.from(secret).toString("base64")));

  // 認証なしでは受信・閲覧できない
  ctx.clearCookie();
  assert.equal((await ctx.request("/api/inbox/sync")).status, 401);
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).status, 401);
});

test("sync decrypts, stores locally, deletes from relay; attachments served as downloads", async () => {
  const { relay, ctx, personal } = await pairedSetup();
  await personal.send({ text: "メモ1", files: [{ name: "../../evil<>.txt", type: "text/plain", data: Buffer.from("hello").toString("base64") }] });
  await personal.send({ text: "メモ2", files: [] });

  const sync = await ctx.request("/api/inbox/sync");
  assert.equal(sync.status, 200, JSON.stringify(sync.data));
  assert.deepEqual(sync.data, { received: 2, failed: [] });
  assert.equal([...relay.env.RELAY.store.keys()].filter((k) => k.startsWith("msg:")).length, 0);

  const items = (await ctx.request("/api/inbox/items", { method: "GET" })).data.items;
  assert.deepEqual(items.map((i) => i.text).sort(), ["メモ1", "メモ2"]);
  const withFile = items.find((i) => i.files.length);
  assert.equal(withFile.files[0].name, "evil__.txt");
  const file = await ctx.request(`/api/inbox/items/${withFile.id}/files/0`, { method: "GET" });
  assert.equal(file.headers["Content-Type"], "application/octet-stream");
  assert.match(file.headers["Content-Disposition"], /^attachment;/);
  assert.equal(file.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(Buffer.from(file.data).toString(), "hello");

  assert.equal((await ctx.request(`/api/inbox/items/${withFile.id}/delete`)).status, 200);
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).data.items.length, 1);

  const status = (await ctx.request("/api/inbox/relay", { method: "GET" })).data;
  assert.equal(status.myFingerprint, await E2E.fingerprint(JSON.parse(fs.readFileSync(path.join(ctx.dir, "keys.json"), "utf8")).publicKeys));
  assert.equal(status.peerFingerprint, await E2E.fingerprint(personal.keys.publicKeys));
});

test("work → personal: only the personal device can decrypt", async () => {
  const { ctx, personal } = await pairedSetup();
  const sent = await ctx.request("/api/inbox/send", { body: { text: "PCから送るメモ", files: [{ name: "a.txt", type: "text/plain", data: Buffer.from("x").toString("base64") }] } });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const [message] = await personal.receive();
  assert.equal(message.payload.text, "PCから送るメモ");
  assert.equal(message.payload.files[0].name, "a.txt");
  // 別の鍵では復号できない
  const other = await E2E.generateDeviceKeys();
  const workKeys = JSON.parse(fs.readFileSync(path.join(ctx.dir, "keys.json"), "utf8")).publicKeys;
  const envelope = await E2E.encryptMessage({ payload: { text: "x" }, from: "work", recipientKeys: personal.keys.publicKeys, senderSignPrivate: (await E2E.importPrivateKeys(JSON.parse(fs.readFileSync(path.join(ctx.dir, "keys.json"), "utf8")))).signPrivate });
  await assert.rejects(E2E.decryptMessage({ envelope, me: "personal", recipientEncPrivate: other.encPrivate, senderKeys: workKeys }), /復号/);
});

test("tampered or forged messages are rejected and left on the relay", async () => {
  const { relay, ctx, personal } = await pairedSetup();
  await personal.send({ text: "正規" });
  const [key, entry] = [...relay.env.RELAY.store].find(([k]) => k.startsWith("msg:work:"));
  const envelope = JSON.parse(entry.value);
  envelope.ct = Buffer.from(Buffer.from(envelope.ct, "base64").map((b, i) => (i === 0 ? b ^ 1 : b))).toString("base64");
  entry.value = JSON.stringify(envelope);

  // 私用デバイスの署名鍵を持たない第三者が、私用デバイスを装って暗号化したもの
  const attacker = await E2E.generateDeviceKeys();
  const workPublic = JSON.parse(fs.readFileSync(path.join(ctx.dir, "keys.json"), "utf8")).publicKeys;
  const forged = await E2E.encryptMessage({ payload: { text: "偽物" }, from: "personal", recipientKeys: workPublic, senderSignPrivate: attacker.signPrivate });
  await relay.env.RELAY.put("msg:work:000000000000001-0000000000000001", JSON.stringify(forged));

  const sync = await ctx.request("/api/inbox/sync");
  assert.equal(sync.data.received, 0);
  assert.equal(sync.data.failed.length, 2);
  assert.ok(sync.data.failed.every((f) => /署名/.test(f)));
  assert.ok(relay.env.RELAY.store.has(key));
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).data.items.length, 0);
});

test("peer key substitution by the relay is detected (pinned keys)", async () => {
  const { relay, ctx, personal } = await pairedSetup();
  await personal.send({ text: "1回目" });
  assert.equal((await ctx.request("/api/inbox/sync")).data.received, 1);
  const attacker = await E2E.generateDeviceKeys();
  await relay.env.RELAY.put("device:personal", JSON.stringify(attacker.publicKeys));
  const sync = await ctx.request("/api/inbox/sync");
  assert.equal(sync.status, 409);
  assert.match(sync.data.error, /鍵が以前と変わっています/);
  assert.equal((await ctx.request("/api/inbox/send", { body: { text: "x" } })).status, 409);
});

test("relay pairing requires device auth, https and the right code", async () => {
  const relay = await createRelay();
  const ctx = setup({ relay });
  assert.equal((await ctx.request("/api/inbox/relay/pair", { body: { relayUrl: RELAY_URL, pairingCode: PAIRING_CODE } })).status, 401);
  await registerAndLogin(ctx);
  assert.equal((await ctx.request("/api/inbox/relay/pair", { body: { relayUrl: "http://relay.example", pairingCode: PAIRING_CODE } })).status, 400);
  assert.equal((await ctx.request("/api/inbox/relay/pair", { body: { relayUrl: RELAY_URL, pairingCode: "wrong" } })).status, 401);
  assert.equal(fs.existsSync(path.join(ctx.dir, "keys.json")), false);
  assert.equal((await ctx.request("/api/inbox/sync")).status, 409);
  assert.equal((await ctx.request("/api/inbox/relay/pair", { body: { relayUrl: RELAY_URL, pairingCode: PAIRING_CODE } })).status, 200);
  assert.equal((await ctx.request("/api/inbox/relay/pair", { body: { relayUrl: RELAY_URL, pairingCode: PAIRING_CODE } })).status, 409);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(ctx.dir, "keys.json")).mode & 0o077, 0);
  assert.equal((await ctx.request("/api/inbox/send", { body: { text: "x" } })).status, 409); // 私用デバイス未ペアリング
});

test("send validates size and content", async () => {
  const { ctx } = await pairedSetup();
  assert.equal((await ctx.request("/api/inbox/send", { body: { text: " " } })).status, 400);
  const big = Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64");
  assert.equal((await ctx.request("/api/inbox/send", { body: { text: "x", files: [{ name: "b", data: big }] } })).status, 413);
});

test("inbox API is unreachable through proxies and from non-loopback addresses", async () => {
  const ctx = setup();
  for (const headers of [{ "x-forwarded-for": "203.0.113.5" }, { "cf-connecting-ip": "203.0.113.5" }, { host: "notes.example.com" }]) {
    assert.equal((await ctx.request("/api/inbox/status", { method: "GET", headers })).status, 403);
  }
  assert.equal((await ctx.request("/api/inbox/status", { method: "GET", remote: "192.168.0.10" })).status, 403);
});

test("reading requires WebAuthn login; logout locks again", async () => {
  const ctx = setup();
  const authenticator = await registerAndLogin(ctx);
  ctx.clearCookie();
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).status, 401);
  const status = await ctx.request("/api/inbox/status", { method: "GET" });
  assert.deepEqual({ registered: status.data.registered, authenticated: status.data.authenticated }, { registered: 1, authenticated: false });

  const options = await ctx.request("/api/inbox/login/options", { body: {} });
  const login = await ctx.request("/api/inbox/login/verify", { body: { credential: authenticator.get(options.data) } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  assert.match(login.headers["Set-Cookie"], /HttpOnly; SameSite=Strict; Path=\/api\/inbox/);
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).status, 200);
  await ctx.request("/api/inbox/logout");
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).status, 401);
});

test("registration requires the console setup code, which rotates after use", async () => {
  const ctx = setup();
  assert.equal((await ctx.request("/api/inbox/register/options", { body: { setupCode: "WRONG-CODE0" } })).status, 401);
  const firstCode = ctx.inbox.getSetupCode();
  await registerAndLogin(ctx);
  assert.notEqual(ctx.inbox.getSetupCode(), firstCode);
  assert.ok(ctx.logs.some((line) => line.includes(ctx.inbox.getSetupCode())));
  assert.equal((await ctx.request("/api/inbox/register/options", { body: { setupCode: firstCode } })).status, 401);
});

test("setup code is locked after repeated failures", async () => {
  const ctx = setup();
  for (let i = 0; i < 5; i++) await ctx.request("/api/inbox/register/options", { body: { setupCode: "nope" } });
  assert.equal((await ctx.request("/api/inbox/register/options", { body: { setupCode: ctx.inbox.getSetupCode() } })).status, 429);
});

test("WebAuthn rejects wrong origin, wrong RP, missing user verification, replayed challenge and bad signature", async () => {
  const ctx = setup();
  const authenticator = await registerAndLogin(ctx);
  ctx.clearCookie();

  const impostor = createAuthenticator();
  const opts = await ctx.request("/api/inbox/login/options", { body: {} });
  assert.equal((await ctx.request("/api/inbox/login/verify", { body: { credential: { ...impostor.get(opts.data), id: authenticator.id } } })).status, 401);

  const options = await ctx.request("/api/inbox/login/options", { body: {} });
  const valid = authenticator.get(options.data);
  assert.equal((await ctx.request("/api/inbox/login/verify", { body: { credential: valid } })).status, 200);
  ctx.clearCookie();
  assert.equal((await ctx.request("/api/inbox/login/verify", { body: { credential: valid } })).status, 400);

  for (const bad of [createAuthenticator({ origin: "https://evil.example" }), createAuthenticator({ rpId: "evil.example" }), createAuthenticator({ flags: 0x01 })]) {
    const reg = await ctx.request("/api/inbox/register/options", { body: { setupCode: ctx.inbox.getSetupCode() } });
    assert.equal((await ctx.request("/api/inbox/register/verify", { body: { credential: bad.create(reg.data) } })).status, 400);
  }
});

test("device auth refuses 127.0.0.1 host and cross-site requests", async () => {
  const ctx = setup();
  assert.equal((await ctx.request("/api/inbox/register/options", { headers: { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}` }, body: { setupCode: ctx.inbox.getSetupCode() } })).status, 400);
  assert.equal((await ctx.request("/api/inbox/register/options", { headers: { origin: "https://evil.example" }, body: { setupCode: ctx.inbox.getSetupCode() } })).status, 403);
  assert.equal((await ctx.request("/api/inbox/register/options", { headers: { "sec-fetch-site": "cross-site" }, body: { setupCode: ctx.inbox.getSetupCode() } })).status, 403);
});

test("sanitizeFileName strips paths and reserved characters", () => {
  assert.equal(sanitizeFileName("C:\\Users\\x\\report.pdf"), "report.pdf");
  assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFileName("..."), "attachment");
  assert.equal(sanitizeFileName('a<b>:"c|?*.txt'), "a_b___c___.txt");
});
