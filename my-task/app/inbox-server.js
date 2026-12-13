// 受信箱（添付エリア）
// - 外部（パブリック URL 経由）からは「ドロップ用トークン」で書き込みのみ可能（一覧・閲覧は不可）
// - 閲覧・削除・トークン発行は、業務 PC 上（localhost 直接アクセス）で
//   WebAuthn（Windows Hello / パスキー）によるデバイス認証を通過したセッションのみ可能
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const webauthn = require("./webauthn");

const LIMITS = {
  body: 15 * 1024 * 1024, // base64 込みの JSON 本文
  text: 100000,
  files: 10,
  fileBytes: 10 * 1024 * 1024, // 1 件あたりの添付合計
  items: 200,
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
        reject(Object.assign(new Error("送信サイズが上限を超えています。"), { status: 413 }));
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
    throw Object.assign(new Error("リクエストが不正です。"), { status: 400 });
  }
}

function sanitizeFileName(name) {
  const base = String(name || "").split(/[\\/]/).pop()
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 120);
  return base || "attachment";
}

function formatId(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${crypto.randomBytes(4).toString("hex")}`;
}

function createSetupCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(10);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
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

function createInbox({ dir: defaultDir, port, now = () => Date.now(), env = process.env, log = console.log }) {
  const dir = path.resolve(env.INBOX_DIR || defaultDir);
  const itemsDir = path.join(dir, "items");
  const authFile = path.join(dir, "auth.json");
  const localHost = `localhost:${port}`;
  const localHosts = [localHost, `127.0.0.1:${port}`];
  const expectedOrigin = `http://${localHost}`;
  const rpId = "localhost";
  const sessions = new Map();
  const challenges = new Map();
  const dropLimiter = createLimiter(20, now);
  const setupLimiter = createLimiter(5, now);
  let setupCode = createSetupCode();
  const publicDropOnly = env.INBOX_PUBLIC_DROP_ONLY === "1";

  function loadAuth() {
    try {
      const data = JSON.parse(fs.readFileSync(authFile, "utf8"));
      return { credentials: Array.isArray(data.credentials) ? data.credentials : [], dropTokenHash: data.dropTokenHash || null, userId: data.userId || null };
    } catch {
      return { credentials: [], dropTokenHash: null, userId: null };
    }
  }

  function saveAuth(auth) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${authFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(auth, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, authFile);
  }

  // localhost への直接アクセスか（トンネル等のプロキシ経由ではないか）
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

  function getSession(req) {
    const cookie = req.headers.cookie || "";
    const match = cookie.match(/(?:^|;\s*)inbox_session=([A-Za-z0-9_-]+)/);
    if (!match) return null;
    const id = sha256(match[1]).toString("hex");
    const session = sessions.get(id);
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
      const clientData = JSON.parse(webauthn.fromB64url(credential?.response?.clientDataJSON).toString("utf8"));
      challenge = clientData.challenge;
    } catch {
      throw Object.assign(new Error("認証応答が不正です。"), { status: 400 });
    }
    const entry = typeof challenge === "string" ? challenges.get(challenge) : null;
    if (entry) challenges.delete(challenge);
    if (!entry || entry.kind !== kind || entry.expires <= now()) throw Object.assign(new Error("チャレンジが無効または期限切れです。もう一度お試しください。"), { status: 400 });
    return challenge;
  }

  function listItems() {
    let entries;
    try { entries = fs.readdirSync(itemsDir); } catch { return []; }
    return entries.filter((name) => ITEM_ID.test(name)).sort().reverse().map((id) => {
      try {
        const item = JSON.parse(fs.readFileSync(path.join(itemsDir, id, "item.json"), "utf8"));
        return { id, createdAt: item.createdAt, text: item.text, files: item.files.map(({ name, size, type }, index) => ({ index, name, size, type })) };
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  function countItems() {
    try { return fs.readdirSync(itemsDir).filter((name) => ITEM_ID.test(name)).length; } catch { return 0; }
  }

  async function handleDrop(req, res) {
    const auth = loadAuth();
    if (!auth.dropTokenHash) return sendJson(res, 503, { error: "受信箱はまだ有効化されていません。" });
    if (dropLimiter.locked()) return sendJson(res, 429, { error: "失敗が続いたため一時的に受付を停止しています。しばらくしてから再試行してください。" });
    const data = await readJson(req, LIMITS.body);
    const token = typeof data.token === "string" ? data.token : "";
    if (!crypto.timingSafeEqual(sha256(token), Buffer.from(auth.dropTokenHash, "hex"))) {
      dropLimiter.fail();
      return sendJson(res, 401, { error: "トークンが正しくありません。" });
    }
    const text = typeof data.text === "string" ? data.text : "";
    if (text.length > LIMITS.text) return sendJson(res, 400, { error: `本文は${LIMITS.text}文字以内にしてください。` });
    const files = Array.isArray(data.files) ? data.files : [];
    if (files.length > LIMITS.files) return sendJson(res, 400, { error: `添付は${LIMITS.files}件までです。` });
    const decoded = [];
    let total = 0;
    for (const file of files) {
      if (!file || typeof file.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) return sendJson(res, 400, { error: "添付ファイルが不正です。" });
      const bytes = Buffer.from(file.data, "base64");
      total += bytes.length;
      if (total > LIMITS.fileBytes) return sendJson(res, 413, { error: "添付ファイルの合計サイズが上限（10MB）を超えています。" });
      const type = typeof file.type === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : "application/octet-stream";
      decoded.push({ name: sanitizeFileName(file.name), type, bytes });
    }
    if (!text.trim() && !decoded.length) return sendJson(res, 400, { error: "メモか添付ファイルを入力してください。" });
    if (countItems() >= LIMITS.items) return sendJson(res, 507, { error: "受信箱がいっぱいです。業務PCで整理してください。" });

    const id = formatId(now());
    const itemDir = path.join(itemsDir, id);
    fs.mkdirSync(itemDir, { recursive: true });
    decoded.forEach((file, index) => fs.writeFileSync(path.join(itemDir, `${index}.bin`), file.bytes));
    const meta = { createdAt: new Date(now()).toISOString(), text, files: decoded.map(({ name, type, bytes }) => ({ name, type, size: bytes.length })) };
    fs.writeFileSync(path.join(itemDir, "item.json"), JSON.stringify(meta, null, 2), "utf8");
    return sendJson(res, 200, { ok: true });
  }

  async function handleLocal(req, res, pathname) {
    const auth = loadAuth();
    const hostOk = req.headers.host === localHost;

    if (pathname === "/api/inbox/status" && req.method === "GET") {
      return sendJson(res, 200, { registered: auth.credentials.length, authenticated: Boolean(getSession(req)), dropConfigured: Boolean(auth.dropTokenHash), hostOk, expectedOrigin });
    }
    if (req.method !== "POST" && !(req.method === "GET" && pathname.startsWith("/api/inbox/items"))) return sendJson(res, 405, { error: "Method Not Allowed" });
    if (req.method === "POST" && (!isSameOriginPost(req) || !req.headers["content-type"]?.startsWith("application/json"))) return sendJson(res, 403, { error: "このアプリからのみ実行できます。" });

    if (pathname.startsWith("/api/inbox/register/") || pathname.startsWith("/api/inbox/login/")) {
      if (!hostOk) return sendJson(res, 400, { error: `デバイス認証は ${expectedOrigin} で開いたときのみ利用できます。` });
    }

    if (pathname === "/api/inbox/register/options") {
      const data = await readJson(req);
      if (setupLimiter.locked()) return sendJson(res, 429, { error: "登録コードの失敗が続いたため一時的にロックしています。" });
      if (typeof data.setupCode !== "string" || !safeEqualText(data.setupCode.trim().toUpperCase(), setupCode)) {
        setupLimiter.fail();
        return sendJson(res, 401, { error: "登録コードが正しくありません。サーバーを起動したコンソールに表示されたコードを入力してください。" });
      }
      setupLimiter.reset();
      if (!auth.userId) { auth.userId = crypto.randomBytes(16).toString("base64url"); saveAuth(auth); }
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
      saveAuth(auth);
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
        saveAuth(auth);
      } catch (e) {
        return sendJson(res, 401, { error: e.message });
      }
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": createSession(stored.id) });
    }

    if (pathname === "/api/inbox/logout") {
      const cookie = (req.headers.cookie || "").match(/(?:^|;\s*)inbox_session=([A-Za-z0-9_-]+)/);
      if (cookie) sessions.delete(sha256(cookie[1]).toString("hex"));
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": "inbox_session=; HttpOnly; SameSite=Strict; Path=/api/inbox; Max-Age=0" });
    }

    // ここから下は認証済みセッションが必要
    if (!getSession(req)) return sendJson(res, 401, { error: "デバイス認証が必要です。" });

    if (pathname === "/api/inbox/items" && req.method === "GET") {
      return sendJson(res, 200, { items: listItems() });
    }

    const fileMatch = pathname.match(/^\/api\/inbox\/items\/([^/]+)\/files\/(\d+)$/);
    if (fileMatch && req.method === "GET" && ITEM_ID.test(fileMatch[1])) {
      const itemDir = path.join(itemsDir, fileMatch[1]);
      let meta;
      try { meta = JSON.parse(fs.readFileSync(path.join(itemDir, "item.json"), "utf8")); } catch { return sendJson(res, 404, { error: "Not Found" }); }
      const index = Number(fileMatch[2]);
      const file = meta.files[index];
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

    if (pathname === "/api/inbox/drop-token" && req.method === "POST") {
      const token = crypto.randomBytes(24).toString("base64url");
      auth.dropTokenHash = sha256(token).toString("hex");
      saveAuth(auth);
      dropLimiter.reset();
      return sendJson(res, 200, { token });
    }

    return sendJson(res, 404, { error: "Not Found" });
  }

  // 戻り値 true: このモジュールで応答済み
  async function handle(req, res, pathname) {
    if (pathname !== "/api/inbox" && !pathname.startsWith("/api/inbox/")) return false;
    try {
      if (pathname === "/api/inbox/drop") {
        if (req.method !== "POST" || !req.headers["content-type"]?.startsWith("application/json")) sendJson(res, 405, { error: "Method Not Allowed" });
        else await handleDrop(req, res);
        return true;
      }
      // 閲覧系はトンネル経由（パブリック URL）では一切受け付けない
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { error: "受信箱の閲覧は業務PC上の http://localhost からのみ可能です。" });
        return true;
      }
      await handleLocal(req, res, pathname);
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status || 500, { error: e.status ? e.message : "サーバーエラーが発生しました。" });
    }
    return true;
  }

  // INBOX_PUBLIC_DROP_ONLY=1 のとき、パブリック URL 経由ではドロップページ以外を拒否する
  function isBlockedPublicRequest(req, pathname) {
    if (!publicDropOnly || isLocalRequest(req)) return false;
    return !["/drop", "/drop.html", "/drop.js", "/api/inbox/drop"].includes(pathname);
  }

  return { handle, isLocalRequest, isBlockedPublicRequest, getSetupCode: () => setupCode, publicDropOnly, dir };
}

module.exports = { createInbox, sanitizeFileName, LIMITS };
