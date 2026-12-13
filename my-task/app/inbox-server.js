// 受信箱（添付エリア）— 業務PC側
//
// 私用デバイス ↔ 業務PC のメモ・ファイルのやり取りは、Cloudflare Workers の中継サーバーを経由する。
// - 中継サーバーには暗号文しか置かれない（E2E 暗号: relay/public/e2e-crypto.js）
// - 業務PC側の操作（受信・送信・閲覧・削除・ペアリング）は、すべて localhost 直接アクセス かつ
//   WebAuthn（Windows Hello / パスキー）によるデバイス認証を通過したセッションでのみ可能
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const webauthn = require("./webauthn");
const E2E = require("../relay/public/e2e-crypto.js");

const DEVICE = "work";
const LIMITS = {
  body: 10 * 1024 * 1024, // 送信 API の JSON 本文（base64 込み）
  text: 100000,
  files: 10,
  fileBytes: 5 * 1024 * 1024, // 1 件あたりの添付合計
  items: 500,
};
const SESSION_TTL = 15 * 60 * 1000;
const CHALLENGE_TTL = 2 * 60 * 1000;
const LOCK_WINDOW = 15 * 60 * 1000;
const ITEM_ID = /^\d{8}T\d{6}-[0-9a-f]{8}$/;
const FORWARD_HEADERS = ["x-forwarded-for", "x-forwarded-host", "forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip", "x-original-host"];

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest();
}

function safeEqualText(a, b) {
  return crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
}

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(data));
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    let failed = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (failed) return;
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        failed = true;
        body = "";
        reject(httpError(413, "送信サイズが上限を超えています。"));
      } else {
        body += chunk;
      }
    });
    req.on("end", () => { if (!failed) resolve(body); });
    req.on("error", reject);
  });
}

async function readJson(req, limit = 100000) {
  const body = await readBody(req, limit);
  try {
    const data = JSON.parse(body);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw httpError(400, "リクエストが不正です。");
  }
}

function sanitizeFileName(name) {
  const base = String(name || "").split(/[\\/]/).pop()
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 120);
  return base || "attachment";
}

// { text, files: [{ name, type, data(base64) }] } を検証してデコード
function validatePayload(payload) {
  if (!payload || typeof payload !== "object") throw httpError(400, "内容が不正です。");
  const text = typeof payload.text === "string" ? payload.text : "";
  if (text.length > LIMITS.text) throw httpError(400, `本文は${LIMITS.text}文字以内にしてください。`);
  const files = Array.isArray(payload.files) ? payload.files : [];
  if (files.length > LIMITS.files) throw httpError(400, `添付は${LIMITS.files}件までです。`);
  let total = 0;
  const decoded = files.map((file) => {
    if (!file || typeof file.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) throw httpError(400, "添付ファイルが不正です。");
    const bytes = Buffer.from(file.data, "base64");
    total += bytes.length;
    if (total > LIMITS.fileBytes) throw httpError(413, "添付ファイルの合計サイズが上限（5MB）を超えています。");
    const type = typeof file.type === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : "application/octet-stream";
    return { name: sanitizeFileName(file.name), type, bytes };
  });
  if (!text.trim() && !decoded.length) throw httpError(400, "メモか添付ファイルを入力してください。");
  return { text, files: decoded };
}

function formatId(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${crypto.randomBytes(4).toString("hex")}`;
}

function createSetupCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const chars = [...crypto.randomBytes(10)].map((b) => alphabet[b % alphabet.length]).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

// 失敗回数による一時ロック
function createLimiter(maxFailures, now) {
  let failures = [];
  return {
    locked() {
      failures = failures.filter((t) => now() - t < LOCK_WINDOW);
      return failures.length >= maxFailures;
    },
    fail() { failures.push(now()); },
    reset() { failures = []; },
  };
}

function normalizeRelayUrl(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { throw httpError(400, "中継サーバーの URL が不正です。"); }
  if (url.protocol !== "https:" || url.username || url.password) throw httpError(400, "中継サーバーの URL は https:// で指定してください。");
  return url.origin;
}

function createInbox({ dir: defaultDir, port, now = () => Date.now(), env = process.env, log = console.log, fetch: fetchImpl = globalThis.fetch }) {
  const dir = path.resolve(env.INBOX_DIR || defaultDir);
  const itemsDir = path.join(dir, "items");
  const authFile = path.join(dir, "auth.json");
  const relayFile = path.join(dir, "relay.json");
  const keysFile = path.join(dir, "keys.json");
  const localHost = `localhost:${port}`;
  const localHosts = [localHost, `127.0.0.1:${port}`];
  const expectedOrigin = `http://${localHost}`;
  const rpId = "localhost";
  const sessions = new Map();
  const challenges = new Map();
  const setupLimiter = createLimiter(5, now);
  let setupCode = createSetupCode();
  let syncing = null;

  function readJsonFile(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
  }

  function writeJsonFile(file, data, mode = 0o600) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode });
    fs.renameSync(tmp, file);
  }

  function loadAuth() {
    const data = readJsonFile(authFile, {});
    return { credentials: Array.isArray(data.credentials) ? data.credentials : [], userId: data.userId || null };
  }

  // localhost への直接アクセスか（プロキシ・トンネル経由ではないか）
  function isLocalRequest(req) {
    const remote = req.socket?.remoteAddress || "";
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) return false;
    if (!localHosts.includes(req.headers.host)) return false;
    return !FORWARD_HEADERS.some((name) => req.headers[name] !== undefined);
  }

  function isSameOriginPost(req) {
    if (req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) return false;
    const origin = req.headers.origin;
    return !origin || localHosts.some((host) => origin === `http://${host}`);
  }

  function sessionToken(req) {
    const match = (req.headers.cookie || "").match(/(?:^|;\s*)inbox_session=([A-Za-z0-9_-]+)/);
    return match ? sha256(match[1]).toString("hex") : null;
  }

  function getSession(req) {
    const id = sessionToken(req);
    const session = id && sessions.get(id);
    if (!session) return null;
    if (session.expires <= now()) { sessions.delete(id); return null; }
    return session;
  }

  function createSession(credentialId) {
    const token = crypto.randomBytes(32).toString("base64url");
    sessions.set(sha256(token).toString("hex"), { credentialId, expires: now() + SESSION_TTL });
    return `inbox_session=${token}; HttpOnly; SameSite=Strict; Path=/api/inbox; Max-Age=${SESSION_TTL / 1000}`;
  }

  function issueChallenge(kind) {
    for (const [key, value] of challenges) if (value.expires <= now()) challenges.delete(key);
    const challenge = crypto.randomBytes(32).toString("base64url");
    challenges.set(challenge, { kind, expires: now() + CHALLENGE_TTL });
    return challenge;
  }

  function consumeChallenge(credential, kind) {
    let challenge;
    try {
      challenge = JSON.parse(webauthn.fromB64url(credential?.response?.clientDataJSON).toString("utf8")).challenge;
    } catch {
      throw httpError(400, "認証応答が不正です。");
    }
    const entry = typeof challenge === "string" ? challenges.get(challenge) : null;
    if (entry) challenges.delete(challenge);
    if (!entry || entry.kind !== kind || entry.expires <= now()) throw httpError(400, "チャレンジが無効または期限切れです。もう一度お試しください。");
    return challenge;
  }

  // --- ローカル保存（受信済みアイテム） ---
  function listItems() {
    let entries;
    try { entries = fs.readdirSync(itemsDir); } catch { return []; }
    return entries.filter((name) => ITEM_ID.test(name)).sort().reverse().map((id) => {
      const item = readJsonFile(path.join(itemsDir, id, "item.json"), null);
      if (!item) return null;
      return { id, createdAt: item.createdAt, receivedAt: item.receivedAt, text: item.text, files: item.files.map(({ name, size, type }, index) => ({ index, name, size, type })) };
    }).filter(Boolean);
  }

  function saveItem({ text, files }, createdAt) {
    const count = (() => { try { return fs.readdirSync(itemsDir).filter((n) => ITEM_ID.test(n)).length; } catch { return 0; } })();
    if (count >= LIMITS.items) throw httpError(507, "受信箱がいっぱいです。不要なアイテムを削除してください。");
    const id = formatId(now());
    const itemDir = path.join(itemsDir, id);
    fs.mkdirSync(itemDir, { recursive: true });
    files.forEach((file, index) => fs.writeFileSync(path.join(itemDir, `${index}.bin`), file.bytes));
    const meta = { createdAt, receivedAt: new Date(now()).toISOString(), text, files: files.map(({ name, type, bytes }) => ({ name, type, size: bytes.length })) };
    fs.writeFileSync(path.join(itemDir, "item.json"), JSON.stringify(meta, null, 2), "utf8");
    return id;
  }

  // --- 中継サーバー ---
  async function loadKeys() {
    const stored = readJsonFile(keysFile, null);
    return stored ? E2E.importPrivateKeys(stored) : null;
  }

  async function relayRequest(keys, relayUrl, method, pathWithQuery, body) {
    const headers = await E2E.signRequest({ signPrivate: keys.signPrivate, device: DEVICE, method, pathWithQuery, now: now() });
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetchImpl(`${relayUrl}${pathWithQuery}`, { method, headers, body });
    } catch {
      throw httpError(502, "中継サーバーに接続できません。ネットワーク（プロキシ設定など）を確認してください。");
    }
    const text = await response.text();
    if (!response.ok) {
      let message = `中継サーバーエラー (${response.status})`;
      try { message = JSON.parse(text).error || message; } catch { /* ignore */ }
      throw httpError(response.status === 404 ? 404 : 502, message);
    }
    return text;
  }

  async function relayContext() {
    const relay = readJsonFile(relayFile, null);
    const keys = await loadKeys();
    if (!relay?.relayUrl || !keys) throw httpError(409, "中継サーバーとのペアリングがまだです。");
    return { relay, keys };
  }

  // 相手（私用デバイス）の公開鍵を取得し、初回の鍵に固定（TOFU）。変わっていたら停止
  async function peerKeys({ relay, keys }) {
    let data;
    try {
      data = JSON.parse(await relayRequest(keys, relay.relayUrl, "GET", "/v1/peer"));
    } catch (e) {
      if (e.status === 404) throw httpError(409, "私用デバイスがまだペアリングされていません。");
      throw e;
    }
    if (relay.peerKeys && !E2E.samePublicKeys(relay.peerKeys, data.keys)) {
      throw httpError(409, "私用デバイスの鍵が以前と変わっています。中継サーバーが改ざんされた可能性があるため、送受信を停止しました。");
    }
    if (!relay.peerKeys) {
      relay.peerKeys = { sign: E2E.publicJwk(data.keys.sign), enc: E2E.publicJwk(data.keys.enc) };
      writeJsonFile(relayFile, relay);
    }
    return relay.peerKeys;
  }

  async function relayStatus() {
    const relay = readJsonFile(relayFile, null);
    const stored = readJsonFile(keysFile, null);
    return {
      relayUrl: relay?.relayUrl || null,
      paired: Boolean(relay?.relayUrl && stored),
      myFingerprint: stored ? await E2E.fingerprint(stored.publicKeys) : null,
      peerFingerprint: relay?.peerKeys ? await E2E.fingerprint(relay.peerKeys) : null,
    };
  }

  async function pairRelay({ relayUrl, pairingCode }) {
    if (readJsonFile(relayFile, null)?.relayUrl && readJsonFile(keysFile, null)) throw httpError(409, "すでにペアリング済みです。");
    const origin = normalizeRelayUrl(relayUrl);
    const generated = await E2E.generateDeviceKeys({ extractable: true });
    let response;
    try {
      response = await fetchImpl(`${origin}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device: DEVICE, code: String(pairingCode || ""), keys: generated.publicKeys }),
      });
    } catch {
      throw httpError(502, "中継サーバーに接続できません。");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw httpError(response.status === 401 || response.status === 409 ? response.status : 502, data.error || "ペアリングに失敗しました。");
    writeJsonFile(keysFile, await E2E.exportPrivateKeys(generated));
    writeJsonFile(relayFile, { relayUrl: origin });
    return relayStatus();
  }

  async function syncFromRelay() {
    const context = await relayContext();
    const senderKeys = await peerKeys(context);
    const { messages } = JSON.parse(await relayRequest(context.keys, context.relay.relayUrl, "GET", "/v1/messages"));
    const result = { received: 0, failed: [] };
    for (const message of messages.sort((a, b) => (a.id < b.id ? -1 : 1))) {
      try {
        const envelope = await relayRequest(context.keys, context.relay.relayUrl, "GET", `/v1/messages/${encodeURIComponent(message.id)}`);
        const { createdAt, payload } = await E2E.decryptMessage({ envelope, me: DEVICE, recipientEncPrivate: context.keys.encPrivate, senderKeys });
        saveItem(validatePayload(payload), createdAt);
        await relayRequest(context.keys, context.relay.relayUrl, "POST", `/v1/messages/${encodeURIComponent(message.id)}/delete`, "{}");
        result.received++;
      } catch (e) {
        if (e.status === 507) { result.failed.push(e.message); break; }
        result.failed.push(`${message.id}: ${e.message}`); // 失敗したものは中継サーバーに残す
      }
    }
    return result;
  }

  async function sendToPersonal(data) {
    const { text, files } = validatePayload(data);
    const context = await relayContext();
    const recipientKeys = await peerKeys(context);
    const payload = { text, files: files.map(({ name, type, bytes }) => ({ name, type, data: bytes.toString("base64") })) };
    const envelope = await E2E.encryptMessage({ payload, from: DEVICE, recipientKeys, senderSignPrivate: context.keys.signPrivate, now: new Date(now()) });
    await relayRequest(context.keys, context.relay.relayUrl, "POST", "/v1/messages", JSON.stringify(envelope));
    return { ok: true };
  }

  async function handleLocal(req, res, pathname) {
    const auth = loadAuth();
    const hostOk = req.headers.host === localHost;

    if (pathname === "/api/inbox/status" && req.method === "GET") {
      return sendJson(res, 200, { registered: auth.credentials.length, authenticated: Boolean(getSession(req)), hostOk, expectedOrigin });
    }
    if (req.method !== "POST" && !(req.method === "GET" && (pathname.startsWith("/api/inbox/items") || pathname === "/api/inbox/relay"))) return sendJson(res, 405, { error: "Method Not Allowed" });
    if (req.method === "POST" && (!isSameOriginPost(req) || !req.headers["content-type"]?.startsWith("application/json"))) return sendJson(res, 403, { error: "このアプリからのみ実行できます。" });

    if ((pathname.startsWith("/api/inbox/register/") || pathname.startsWith("/api/inbox/login/")) && !hostOk) {
      return sendJson(res, 400, { error: `デバイス認証は ${expectedOrigin} で開いたときのみ利用できます。` });
    }

    if (pathname === "/api/inbox/register/options") {
      const data = await readJson(req);
      if (setupLimiter.locked()) return sendJson(res, 429, { error: "登録コードの失敗が続いたため一時的にロックしています。" });
      if (typeof data.setupCode !== "string" || !safeEqualText(data.setupCode.trim().toUpperCase(), setupCode)) {
        setupLimiter.fail();
        return sendJson(res, 401, { error: "登録コードが正しくありません。サーバーを起動したコンソールに表示されたコードを入力してください。" });
      }
      setupLimiter.reset();
      if (!auth.userId) { auth.userId = crypto.randomBytes(16).toString("base64url"); writeJsonFile(authFile, auth); }
      return sendJson(res, 200, {
        challenge: issueChallenge("register"),
        rp: { name: "Daily Notes 受信箱", id: rpId },
        user: { id: auth.userId, name: "daily-notes-owner", displayName: "Daily Notes 受信箱" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "preferred" },
        attestation: "none",
        timeout: 60000,
        excludeCredentials: auth.credentials.map(({ id }) => ({ type: "public-key", id })),
      });
    }

    if (pathname === "/api/inbox/register/verify") {
      const data = await readJson(req);
      const challenge = consumeChallenge(data.credential, "register");
      let verified;
      try { verified = webauthn.verifyRegistration({ credential: data.credential, expectedChallenge: challenge, expectedOrigin, rpId }); } catch (e) { return sendJson(res, 400, { error: e.message }); }
      if (auth.credentials.some(({ id }) => id === verified.id)) return sendJson(res, 409, { error: "このデバイスは登録済みです。" });
      const label = typeof data.label === "string" && data.label.trim() ? data.label.trim().slice(0, 60) : "業務PC";
      auth.credentials.push({ ...verified, label, createdAt: new Date(now()).toISOString() });
      writeJsonFile(authFile, auth);
      setupCode = createSetupCode(); // 登録コードは使い捨て
      log(`受信箱にデバイス「${label}」を登録しました。次の登録コード: ${setupCode}`);
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": createSession(verified.id) });
    }

    if (pathname === "/api/inbox/login/options") {
      if (!auth.credentials.length) return sendJson(res, 400, { error: "登録済みのデバイスがありません。" });
      return sendJson(res, 200, {
        challenge: issueChallenge("login"),
        rpId,
        userVerification: "required",
        timeout: 60000,
        allowCredentials: auth.credentials.map(({ id }) => ({ type: "public-key", id })),
      });
    }

    if (pathname === "/api/inbox/login/verify") {
      const data = await readJson(req);
      const challenge = consumeChallenge(data.credential, "login");
      const stored = auth.credentials.find(({ id }) => id === data.credential?.id);
      if (!stored) return sendJson(res, 401, { error: "未登録のデバイスです。" });
      try {
        const { signCount } = webauthn.verifyAuthentication({ credential: data.credential, stored, expectedChallenge: challenge, expectedOrigin, rpId });
        stored.signCount = signCount;
        stored.lastUsedAt = new Date(now()).toISOString();
        writeJsonFile(authFile, auth);
      } catch (e) {
        return sendJson(res, 401, { error: e.message });
      }
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": createSession(stored.id) });
    }

    if (pathname === "/api/inbox/logout") {
      const id = sessionToken(req);
      if (id) sessions.delete(id);
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": "inbox_session=; HttpOnly; SameSite=Strict; Path=/api/inbox; Max-Age=0" });
    }

    // ここから下は認証済みセッションが必要
    if (!getSession(req)) return sendJson(res, 401, { error: "デバイス認証が必要です。" });

    if (pathname === "/api/inbox/relay" && req.method === "GET") return sendJson(res, 200, await relayStatus());
    if (pathname === "/api/inbox/relay/pair") return sendJson(res, 200, await pairRelay(await readJson(req)));
    if (pathname === "/api/inbox/sync") {
      if (!syncing) syncing = syncFromRelay().finally(() => { syncing = null; });
      return sendJson(res, 200, await syncing);
    }
    if (pathname === "/api/inbox/send") return sendJson(res, 200, await sendToPersonal(await readJson(req, LIMITS.body)));

    if (pathname === "/api/inbox/items" && req.method === "GET") return sendJson(res, 200, { items: listItems() });

    const fileMatch = pathname.match(/^\/api\/inbox\/items\/([^/]+)\/files\/(\d+)$/);
    if (fileMatch && req.method === "GET" && ITEM_ID.test(fileMatch[1])) {
      const itemDir = path.join(itemsDir, fileMatch[1]);
      const meta = readJsonFile(path.join(itemDir, "item.json"), null);
      const index = Number(fileMatch[2]);
      const file = meta?.files[index];
      if (!file) return sendJson(res, 404, { error: "Not Found" });
      const bytes = fs.readFileSync(path.join(itemDir, `${index}.bin`));
      // 外部から持ち込まれたファイルなので、ブラウザ内で表示・実行させず必ずダウンロードさせる
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
        "Cache-Control": "no-store",
      });
      res.end(bytes);
      return;
    }

    const deleteMatch = pathname.match(/^\/api\/inbox\/items\/([^/]+)\/delete$/);
    if (deleteMatch && req.method === "POST" && ITEM_ID.test(deleteMatch[1])) {
      const itemDir = path.join(itemsDir, deleteMatch[1]);
      if (!fs.existsSync(itemDir)) return sendJson(res, 404, { error: "Not Found" });
      fs.rmSync(itemDir, { recursive: true, force: true });
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: "Not Found" });
  }

  // 戻り値 true: このモジュールで応答済み
  async function handle(req, res, pathname) {
    if (pathname !== "/api/inbox" && !pathname.startsWith("/api/inbox/")) return false;
    try {
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { error: "受信箱は業務PC上の http://localhost からのみ利用できます。" });
        return true;
      }
      await handleLocal(req, res, pathname);
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status || 500, { error: e.status ? e.message : "サーバーエラーが発生しました。" });
    }
    return true;
  }

  return { handle, isLocalRequest, getSetupCode: () => setupCode, dir };
}

module.exports = { createInbox, sanitizeFileName, LIMITS };
