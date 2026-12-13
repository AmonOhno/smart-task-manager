// Daily Notes 受信箱 中継サーバー（Cloudflare Workers + KV）
//
// - 私用デバイス（personal）→ 業務PC（work）の一方向。業務PCは受信のみ
// - 保存するのは暗号文のみ（復号鍵は業務PCのブラウザ内にしかない）
// - 利用できるのはペアリング済みの2台のみ。全リクエストを各デバイスの署名鍵で検証
// - 業務PCの受信（一覧・取得・削除）は、さらに Windows Hello（WebAuthn）で得た短命セッションが必要
// - 私用デバイス用ページ（/）と業務PC用受信ページ（/work.html）は Workers Static Assets で配信
import { verifyRegistration, verifyAuthentication, challengeOf, b64urlEncode } from "./webauthn.mjs";

const DEVICES = ["work", "personal"];
const MAX_ENVELOPE_BYTES = 12 * 1024 * 1024; // 添付5MB → base64二重化で約9MB
const MAX_MESSAGES = 100;
const MESSAGE_TTL = 30 * 24 * 60 * 60;
const SESSION_TTL = 10 * 60;
const CHALLENGE_TTL = 5 * 60;
const CLOCK_SKEW = 300;
const PAIR_FAIL_LIMIT = 10;
const MESSAGE_ID = /^\d{15}-[0-9a-f]{16}$/;
const enc = new TextEncoder();

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromB64(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function publicKeysOf(keys) {
  const ok = (jwk) => jwk && jwk.kty === "EC" && jwk.crv === "P-256" && /^[A-Za-z0-9_-]{43}$/.test(jwk.x) && /^[A-Za-z0-9_-]{43}$/.test(jwk.y);
  if (!keys || !ok(keys.sign) || !ok(keys.enc)) return null;
  return { sign: { kty: "EC", crv: "P-256", x: keys.sign.x, y: keys.sign.y }, enc: { kty: "EC", crv: "P-256", x: keys.enc.x, y: keys.enc.y } };
}

async function readJson(request) {
  try {
    const data = await request.json();
    if (!data || typeof data !== "object") throw new Error();
    return data;
  } catch {
    throw fail(400, "リクエストが不正です。");
  }
}

// --- ペアリングコード ---
async function checkPairingCode(env, code) {
  if (!env.PAIRING_CODE || String(env.PAIRING_CODE).length < 16) throw fail(503, "中継サーバーに PAIRING_CODE（16文字以上）が設定されていません。");
  const failures = Number(await env.RELAY.get("pairfail")) || 0;
  if (failures >= PAIR_FAIL_LIMIT) throw fail(429, "ペアリングの失敗が続いたため、一時的にロックしています。");
  const [a, b] = await Promise.all([sha256Hex(String(code ?? "")), sha256Hex(String(env.PAIRING_CODE))]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  if (diff !== 0) {
    await env.RELAY.put("pairfail", String(failures + 1), { expirationTtl: 3600 });
    throw fail(401, "ペアリングコードが正しくありません。");
  }
}

// --- WebAuthn チャレンジ（KV に保存し、1回だけ使える） ---
async function issueChallenge(env, kind) {
  const challenge = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  await env.RELAY.put(`chal:${challenge}`, kind, { expirationTtl: CHALLENGE_TTL });
  return challenge;
}

async function consumeChallenge(env, credential, kind) {
  const challenge = challengeOf(credential);
  if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw fail(400, "認証応答が不正です。");
  const stored = await env.RELAY.get(`chal:${challenge}`);
  await env.RELAY.delete(`chal:${challenge}`);
  if (stored !== kind) throw fail(400, "チャレンジが無効または期限切れです。もう一度お試しください。");
  return challenge;
}

// --- 署名付きリクエストの検証 ---
async function authenticate(request, env, url) {
  const device = request.headers.get("X-DN-Device");
  const time = request.headers.get("X-DN-Time") || "";
  const nonce = request.headers.get("X-DN-Nonce") || "";
  const sig = request.headers.get("X-DN-Sig") || "";
  if (!DEVICES.includes(device) || !/^\d{1,12}$/.test(time) || !/^[0-9a-f]{32}$/.test(nonce) || !/^[A-Za-z0-9+/]+={0,2}$/.test(sig)) return null;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > CLOCK_SKEW) return null;
  const record = await env.RELAY.get(`device:${device}`, "json");
  if (!record) return null;
  const canonical = `DNRELAY1\n${device}\n${request.method.toUpperCase()}\n${url.pathname}${url.search}\n${time}\n${nonce}`;
  try {
    const key = await crypto.subtle.importKey("jwk", record.sign, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64(sig), enc.encode(canonical)))) return null;
  } catch {
    return null;
  }
  // 変更系リクエストは再送（リプレイ）を拒否
  if (request.method !== "GET") {
    const nonceKey = `nonce:${device}:${nonce}`;
    if (await env.RELAY.get(nonceKey)) return null;
    await env.RELAY.put(nonceKey, "1", { expirationTtl: 600 });
  }
  return { device, record };
}

async function hasSession(request, env) {
  const token = request.headers.get("X-DN-Session") || "";
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  return Boolean(await env.RELAY.get(`session:${await sha256Hex(token)}`));
}

async function handlePairOptions(request, env, url) {
  const data = await readJson(request);
  await checkPairingCode(env, data.code);
  if (data.device !== "work") throw fail(400, "Windows Hello の登録は業務PCのみです。");
  if (await env.RELAY.get("device:work")) throw fail(409, "業務PCは登録済みです。やり直す場合は中継サーバーの KV から device:work を削除してください。");
  return json(200, {
    challenge: await issueChallenge(env, "register"),
    rp: { name: "Daily Notes 受信箱", id: url.hostname },
    user: { id: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))), name: "daily-notes-work", displayName: "Daily Notes 業務PC" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "preferred" },
    attestation: "none",
    timeout: 60000,
  });
}

async function handlePair(request, env, url) {
  const data = await readJson(request);
  await checkPairingCode(env, data.code);
  if (!DEVICES.includes(data.device)) throw fail(400, "デバイス名が不正です。");
  const keys = publicKeysOf(data.keys);
  if (!keys) throw fail(400, "公開鍵が不正です。");
  if (await env.RELAY.get(`device:${data.device}`)) throw fail(409, `このデバイス枠は登録済みです。やり直す場合は中継サーバーの KV から device:${data.device} を削除してください。`);
  const record = { ...keys };
  if (data.device === "work") {
    // 業務PCは Windows Hello（WebAuthn）の登録が必須
    const challenge = await consumeChallenge(env, data.credential, "register");
    try {
      record.webauthn = await verifyRegistration({ credential: data.credential, challenge, origin: url.origin, rpId: url.hostname });
    } catch (e) {
      throw fail(400, e.message);
    }
  }
  await env.RELAY.put(`device:${data.device}`, JSON.stringify(record));
  return json(200, { ok: true });
}

async function handleApi(request, env, url) {
  if (url.pathname === "/v1/pair/options" && request.method === "POST") return handlePairOptions(request, env, url);
  if (url.pathname === "/v1/pair" && request.method === "POST") return handlePair(request, env, url);

  const auth = await authenticate(request, env, url);
  if (!auth) return json(401, { error: "認証に失敗しました（未登録デバイス・署名不正・時刻ずれ・再送）。" });
  const { device, record } = auth;

  if (url.pathname === "/v1/peer" && request.method === "GET") {
    const peer = device === "work" ? "personal" : "work";
    const peerRecord = await env.RELAY.get(`device:${peer}`, "json");
    if (!peerRecord) return json(404, { error: "相手のデバイスがまだペアリングされていません。" });
    return json(200, { device: peer, keys: publicKeysOf(peerRecord) });
  }

  // 私用デバイス → 業務PC への送信（私用デバイスのみ）
  if (url.pathname === "/v1/messages" && request.method === "POST") {
    if (device !== "personal") return json(403, { error: "業務PCからは送信できません。" });
    if (!(await env.RELAY.get("device:work"))) return json(409, { error: "業務PCがまだペアリングされていません。" });
    if (Number(request.headers.get("Content-Length") || 0) > MAX_ENVELOPE_BYTES) return json(413, { error: "メッセージが大きすぎます。" });
    const body = await request.text();
    if (body.length > MAX_ENVELOPE_BYTES || !body.startsWith("{")) return json(413, { error: "メッセージが大きすぎるか不正です。" });
    const existing = await env.RELAY.list({ prefix: "msg:work:" });
    if (existing.keys.length >= MAX_MESSAGES) return json(507, { error: "業務PCの受信待ちが上限に達しています。" });
    const id = `${String(Date.now()).padStart(15, "0")}-${randomHex(8)}`;
    await env.RELAY.put(`msg:work:${id}`, body, { expirationTtl: MESSAGE_TTL, metadata: { size: body.length } });
    return json(200, { ok: true, id });
  }

  // ここから下は業務PCのみ
  if (device !== "work") return json(403, { error: "業務PC専用の操作です。" });

  if (url.pathname === "/v1/auth/options" && request.method === "POST") {
    return json(200, {
      challenge: await issueChallenge(env, "login"),
      rpId: url.hostname,
      userVerification: "required",
      timeout: 60000,
      allowCredentials: [{ type: "public-key", id: record.webauthn.id }],
    });
  }

  if (url.pathname === "/v1/auth/verify" && request.method === "POST") {
    const data = await readJson(request);
    const challenge = await consumeChallenge(env, data.credential, "login");
    try {
      const { signCount } = await verifyAuthentication({ credential: data.credential, stored: record.webauthn, challenge, origin: url.origin, rpId: url.hostname });
      record.webauthn.signCount = signCount;
      await env.RELAY.put("device:work", JSON.stringify(record));
    } catch (e) {
      return json(401, { error: e.message });
    }
    const token = randomHex(32);
    await env.RELAY.put(`session:${await sha256Hex(token)}`, "1", { expirationTtl: SESSION_TTL });
    return json(200, { token, expiresIn: SESSION_TTL });
  }

  // 受信（一覧・取得・削除）は Windows Hello で得たセッションが必要
  if (!(await hasSession(request, env))) return json(401, { error: "Windows Hello による認証が必要です。" });

  if (url.pathname === "/v1/messages" && request.method === "GET") {
    const messages = [];
    let cursor;
    do {
      const page = await env.RELAY.list({ prefix: "msg:work:", cursor });
      for (const key of page.keys) messages.push({ id: key.name.slice("msg:work:".length), ...(key.metadata || {}) });
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return json(200, { messages });
  }

  const match = url.pathname.match(/^\/v1\/messages\/([^/]+)(\/delete)?$/);
  if (match && MESSAGE_ID.test(match[1])) {
    const key = `msg:work:${match[1]}`;
    if (!match[2] && request.method === "GET") {
      const body = await env.RELAY.get(key);
      if (body === null) return json(404, { error: "Not Found" });
      return new Response(body, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    }
    if (match[2] && request.method === "POST") {
      await env.RELAY.delete(key);
      return json(200, { ok: true });
    }
  }
  return json(404, { error: "Not Found" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/v1/")) {
      try {
        return await handleApi(request, env, url);
      } catch (e) {
        return json(e.status || 500, { error: e.status ? e.message : "中継サーバーでエラーが発生しました。" });
      }
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return json(404, { error: "Not Found" });
  },
};
