// Daily Notes 中継サーバー（Cloudflare Workers + KV）
// - 保存するのは暗号文のみ（復号鍵は各デバイスにしかない）
// - 利用できるのはペアリング済みの2台（work / personal）のみ。全リクエストを各デバイスの署名鍵で検証
// - ペアリングは Worker のシークレット PAIRING_CODE を知っている場合に、各デバイス1回だけ可能
const DEVICES = ["work", "personal"];
const MAX_ENVELOPE_BYTES = 12 * 1024 * 1024; // 添付5MB → base64二重化で約9MB
const MAX_MESSAGES = 100;
const MESSAGE_TTL = 30 * 24 * 60 * 60;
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

function peerOf(device) {
  return device === "work" ? "personal" : "work";
}

function fromB64(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function validPublicKeys(keys) {
  const ok = (jwk) => jwk && jwk.kty === "EC" && jwk.crv === "P-256" && /^[A-Za-z0-9_-]{43}$/.test(jwk.x) && /^[A-Za-z0-9_-]{43}$/.test(jwk.y);
  return keys && ok(keys.sign) && ok(keys.enc);
}

async function sameSecret(a, b) {
  const [x, y] = await Promise.all([a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(String(s))))));
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// 署名付きリクエストを検証し、デバイス名を返す（失敗時 null）
async function authenticate(request, env, url) {
  const device = request.headers.get("X-DN-Device");
  const time = request.headers.get("X-DN-Time") || "";
  const nonce = request.headers.get("X-DN-Nonce") || "";
  const sig = request.headers.get("X-DN-Sig") || "";
  if (!DEVICES.includes(device) || !/^\d{1,12}$/.test(time) || !/^[0-9a-f]{32}$/.test(nonce) || !/^[A-Za-z0-9+/]+={0,2}$/.test(sig)) return null;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > CLOCK_SKEW) return null;
  const keys = await env.RELAY.get(`device:${device}`, "json");
  if (!keys) return null;
  const canonical = `DNRELAY1\n${device}\n${request.method.toUpperCase()}\n${url.pathname}${url.search}\n${time}\n${nonce}`;
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: keys.sign.x, y: keys.sign.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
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
  return device;
}

async function handlePair(request, env) {
  if (!env.PAIRING_CODE || String(env.PAIRING_CODE).length < 16) return json(503, { error: "中継サーバーに PAIRING_CODE（16文字以上）が設定されていません。" });
  const failures = Number(await env.RELAY.get("pairfail")) || 0;
  if (failures >= PAIR_FAIL_LIMIT) return json(429, { error: "ペアリングの失敗が続いたため、一時的にロックしています。" });
  let data;
  try { data = await request.json(); } catch { return json(400, { error: "リクエストが不正です。" }); }
  if (!(await sameSecret(data.code, env.PAIRING_CODE))) {
    await env.RELAY.put("pairfail", String(failures + 1), { expirationTtl: 3600 });
    return json(401, { error: "ペアリングコードが正しくありません。" });
  }
  if (!DEVICES.includes(data.device) || !validPublicKeys(data.keys)) return json(400, { error: "デバイス名または公開鍵が不正です。" });
  if (await env.RELAY.get(`device:${data.device}`)) return json(409, { error: "このデバイス枠は登録済みです。やり直す場合は中継サーバーの KV から device:" + data.device + " を削除してください。" });
  const keys = { sign: { kty: "EC", crv: "P-256", x: data.keys.sign.x, y: data.keys.sign.y }, enc: { kty: "EC", crv: "P-256", x: data.keys.enc.x, y: data.keys.enc.y } };
  await env.RELAY.put(`device:${data.device}`, JSON.stringify(keys));
  return json(200, { ok: true });
}

async function handleApi(request, env, url) {
  if (url.pathname === "/v1/pair" && request.method === "POST") return handlePair(request, env);

  const device = await authenticate(request, env, url);
  if (!device) return json(401, { error: "認証に失敗しました（未登録デバイス・署名不正・時刻ずれ・再送）。" });
  const peer = peerOf(device);

  if (url.pathname === "/v1/peer" && request.method === "GET") {
    const keys = await env.RELAY.get(`device:${peer}`, "json");
    if (!keys) return json(404, { error: "相手のデバイスがまだペアリングされていません。" });
    return json(200, { device: peer, keys });
  }

  if (url.pathname === "/v1/messages" && request.method === "GET") {
    const messages = [];
    let cursor;
    do {
      const page = await env.RELAY.list({ prefix: `msg:${device}:`, cursor });
      for (const key of page.keys) messages.push({ id: key.name.slice(`msg:${device}:`.length), ...(key.metadata || {}) });
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return json(200, { messages });
  }

  if (url.pathname === "/v1/messages" && request.method === "POST") {
    if (!(await env.RELAY.get(`device:${peer}`))) return json(409, { error: "相手のデバイスがまだペアリングされていません。" });
    const length = Number(request.headers.get("Content-Length") || 0);
    if (length > MAX_ENVELOPE_BYTES) return json(413, { error: "メッセージが大きすぎます。" });
    const body = await request.text();
    if (body.length > MAX_ENVELOPE_BYTES || !body.startsWith("{")) return json(413, { error: "メッセージが大きすぎるか不正です。" });
    const existing = await env.RELAY.list({ prefix: `msg:${peer}:` });
    if (existing.keys.length >= MAX_MESSAGES) return json(507, { error: "相手の受信待ちが上限に達しています。" });
    const random = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const id = `${String(Date.now()).padStart(15, "0")}-${random}`;
    await env.RELAY.put(`msg:${peer}:${id}`, body, { expirationTtl: MESSAGE_TTL, metadata: { size: body.length, from: device } });
    return json(200, { ok: true, id });
  }

  const match = url.pathname.match(/^\/v1\/messages\/([^/]+)(\/delete)?$/);
  if (match && MESSAGE_ID.test(match[1])) {
    const key = `msg:${device}:${match[1]}`; // 自分宛てのものだけ取得・削除できる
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
      } catch {
        return json(500, { error: "中継サーバーでエラーが発生しました。" });
      }
    }
    // 静的ファイル（私用デバイス用ページ）は Workers Static Assets が配信する
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return json(404, { error: "Not Found" });
  },
};
