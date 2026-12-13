const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createInbox, sanitizeFileName } = require("./inbox-server");

const PORT = 49849;
const ORIGIN = `http://localhost:${PORT}`;

// --- テスト用ソフトウェア認証器 ---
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

// --- HTTP リクエストのモック ---
function setup(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-test-"));
  const logs = [];
  const inbox = createInbox({ dir, port: PORT, env, log: (line) => logs.push(line) });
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

const PUBLIC = { headers: { host: "notes.example.com", origin: "https://notes.example.com", "cf-connecting-ip": "203.0.113.5" } };

test("drop is disabled until a token is issued, then accepts write-only submissions", async () => {
  const ctx = setup();
  assert.equal((await ctx.request("/api/inbox/drop", { ...PUBLIC, body: { token: "x", text: "memo" } })).status, 503);

  await registerAndLogin(ctx);
  const { data: { token } } = await ctx.request("/api/inbox/drop-token");
  ctx.clearCookie();

  assert.equal((await ctx.request("/api/inbox/drop", { ...PUBLIC, body: { token: "wrong", text: "memo" } })).status, 401);
  const ok = await ctx.request("/api/inbox/drop", {
    ...PUBLIC,
    body: { token, text: "週明けにやること", files: [{ name: "../../evil<>.txt", type: "text/plain", data: Buffer.from("hello").toString("base64") }] },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.data, { ok: true });

  // パブリック経由では一覧・閲覧・トークン発行は不可
  for (const route of ["/api/inbox/items", "/api/inbox/status"]) {
    assert.equal((await ctx.request(route, { ...PUBLIC, method: "GET" })).status, 403);
  }
  assert.equal((await ctx.request("/api/inbox/drop-token", PUBLIC)).status, 403);
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).status, 401);

  const [itemDir] = fs.readdirSync(path.join(ctx.dir, "items"));
  const meta = JSON.parse(fs.readFileSync(path.join(ctx.dir, "items", itemDir, "item.json"), "utf8"));
  assert.equal(meta.text, "週明けにやること");
  assert.equal(meta.files[0].name, "evil__.txt");
});

test("reading requires WebAuthn login from localhost and serves attachments as downloads", async () => {
  const ctx = setup();
  const authenticator = await registerAndLogin(ctx);
  const { data: { token } } = await ctx.request("/api/inbox/drop-token");
  await ctx.request("/api/inbox/drop", { ...PUBLIC, body: { token, text: "<img src=x onerror=alert(1)>", files: [{ name: "a.html", type: "text/html", data: Buffer.from("<script>x</script>").toString("base64") }] } });

  ctx.clearCookie();
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).status, 401);
  const status = await ctx.request("/api/inbox/status", { method: "GET" });
  assert.deepEqual({ registered: status.data.registered, authenticated: status.data.authenticated, dropConfigured: status.data.dropConfigured }, { registered: 1, authenticated: false, dropConfigured: true });

  const options = await ctx.request("/api/inbox/login/options", { body: {} });
  const login = await ctx.request("/api/inbox/login/verify", { body: { credential: authenticator.get(options.data) } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  assert.match(login.headers["Set-Cookie"], /HttpOnly; SameSite=Strict; Path=\/api\/inbox/);

  const items = await ctx.request("/api/inbox/items", { method: "GET" });
  assert.equal(items.status, 200);
  assert.equal(items.data.items.length, 1);
  const [item] = items.data.items;
  const file = await ctx.request(`/api/inbox/items/${item.id}/files/0`, { method: "GET" });
  assert.equal(file.status, 200);
  assert.equal(file.headers["Content-Type"], "application/octet-stream");
  assert.match(file.headers["Content-Disposition"], /^attachment;/);
  assert.equal(file.headers["X-Content-Type-Options"], "nosniff");

  assert.equal((await ctx.request(`/api/inbox/items/${item.id}/delete`)).status, 200);
  assert.equal((await ctx.request("/api/inbox/items", { method: "GET" })).data.items.length, 0);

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

  const tryLogin = async (auth, mutate = (c) => c) => {
    const options = await ctx.request("/api/inbox/login/options", { body: {} });
    return ctx.request("/api/inbox/login/verify", { body: { credential: mutate(auth.get(options.data)) } });
  };

  // 別の鍵（同じ ID を名乗る）では署名検証に失敗
  const impostor = createAuthenticator();
  assert.equal((await tryLogin(impostor, (c) => ({ ...c, id: authenticator.id }))).status, 401);

  const options = await ctx.request("/api/inbox/login/options", { body: {} });
  const valid = authenticator.get(options.data);
  assert.equal((await ctx.request("/api/inbox/login/verify", { body: { credential: valid } })).status, 200);
  ctx.clearCookie();
  // 同じチャレンジの再利用は不可
  assert.equal((await ctx.request("/api/inbox/login/verify", { body: { credential: valid } })).status, 400);

  // オリジン違い・RP 違い・本人確認(UV)なしの認証器を登録しようとしても拒否される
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
  // ループバック以外からの接続はローカル扱いしない
  assert.equal((await ctx.request("/api/inbox/status", { method: "GET", remote: "192.168.0.10" })).status, 403);
});

test("drop enforces size limits and token lockout", async () => {
  const ctx = setup();
  await registerAndLogin(ctx);
  const { data: { token } } = await ctx.request("/api/inbox/drop-token");
  const big = Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64");
  assert.equal((await ctx.request("/api/inbox/drop", { ...PUBLIC, body: { token, files: [{ name: "big.bin", data: big }] } })).status, 413);
  assert.equal((await ctx.request("/api/inbox/drop", { ...PUBLIC, body: { token, text: "" } })).status, 400);
  assert.equal((await ctx.request("/api/inbox/drop", { ...PUBLIC, raw: "x".repeat(15 * 1024 * 1024 + 1) })).status, 413);
  for (let i = 0; i < 20; i++) await ctx.request("/api/inbox/drop", { ...PUBLIC, body: { token: "bad", text: "x" } });
  assert.equal((await ctx.request("/api/inbox/drop", { ...PUBLIC, body: { token, text: "x" } })).status, 429);
});

test("public drop-only mode blocks everything except the drop page from public URLs", () => {
  const { inbox } = setup({ INBOX_PUBLIC_DROP_ONLY: "1" });
  const req = (headers, remote = "127.0.0.1") => ({ socket: { remoteAddress: remote }, headers: { host: `localhost:${PORT}`, ...headers } });
  const publicReq = req({ host: "notes.example.com", "x-forwarded-for": "203.0.113.5" });
  assert.equal(inbox.isBlockedPublicRequest(publicReq, "/api/tasks"), true);
  assert.equal(inbox.isBlockedPublicRequest(publicReq, "/"), true);
  assert.equal(inbox.isBlockedPublicRequest(publicReq, "/drop"), false);
  assert.equal(inbox.isBlockedPublicRequest(publicReq, "/api/inbox/drop"), false);
  assert.equal(inbox.isBlockedPublicRequest(req({}), "/api/tasks"), false);
  assert.equal(setup().inbox.isBlockedPublicRequest(publicReq, "/api/tasks"), false);
});

test("sanitizeFileName strips paths and reserved characters", () => {
  assert.equal(sanitizeFileName("C:\\Users\\x\\report.pdf"), "report.pdf");
  assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFileName("..."), "attachment");
  assert.equal(sanitizeFileName('a<b>:"c|?*.txt'), "a_b___c___.txt");
});
