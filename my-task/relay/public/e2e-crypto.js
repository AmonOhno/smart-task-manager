// 私用デバイス ↔ 業務PC のエンドツーエンド暗号（ブラウザ / Node 共通、WebCrypto のみ使用）
//
// - 各デバイスは 署名鍵(ECDSA P-256) と 暗号鍵(ECDH P-256) を持つ
// - メッセージ: 送信ごとの一時 ECDH 鍵 × 受信者の暗号鍵 → HKDF-SHA256 → AES-256-GCM
//   さらに送信者の署名鍵でヘッダ＋暗号文に署名（受信側は署名検証してから復号）
// - 中継サーバーへのリクエストも署名鍵で署名（中継サーバーは登録済み2台以外を拒否）
((root) => {
  "use strict";
  const subtle = (typeof module !== "undefined" && module.exports && typeof require === "function")
    ? require("crypto").webcrypto.subtle
    : root.crypto.subtle;
  const getRandom = (n) => {
    const bytes = new Uint8Array(n);
    (typeof module !== "undefined" && module.exports && typeof require === "function" ? require("crypto").webcrypto : root.crypto).getRandomValues(bytes);
    return bytes;
  };

  const DEVICES = ["work", "personal"];
  const SIGN = { name: "ECDSA", namedCurve: "P-256" };
  const SIGN_PARAMS = { name: "ECDSA", hash: "SHA-256" };
  const ECDH = { name: "ECDH", namedCurve: "P-256" };
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function toB64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = "";
    for (let i = 0; i < u8.length; i += 0x8000) binary += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  function fromB64(text) {
    if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new Error("base64 が不正です。");
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  function peerOf(device) {
    if (!DEVICES.includes(device)) throw new Error("デバイス名が不正です。");
    return device === "work" ? "personal" : "work";
  }

  function publicJwk(jwk) {
    if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") throw new Error("公開鍵が不正です。");
    return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
  }

  // 秘密鍵を保存できる形（Node 側）か、取り出し不可（ブラウザ側）で生成
  async function generateDeviceKeys({ extractable = false } = {}) {
    const sign = await subtle.generateKey(SIGN, extractable, ["sign", "verify"]);
    const encryption = await subtle.generateKey(ECDH, extractable, ["deriveBits"]);
    return { signPrivate: sign.privateKey, encPrivate: encryption.privateKey, publicKeys: await exportPublicKeys(sign.publicKey, encryption.publicKey) };
  }

  async function exportPublicKeys(signPublic, encPublic) {
    return { sign: publicJwk(await subtle.exportKey("jwk", signPublic)), enc: publicJwk(await subtle.exportKey("jwk", encPublic)) };
  }

  async function exportPrivateKeys(keys) {
    return { sign: await subtle.exportKey("jwk", keys.signPrivate), enc: await subtle.exportKey("jwk", keys.encPrivate), publicKeys: keys.publicKeys };
  }

  async function importPrivateKeys(stored) {
    return {
      signPrivate: await subtle.importKey("jwk", stored.sign, SIGN, false, ["sign"]),
      encPrivate: await subtle.importKey("jwk", stored.enc, ECDH, false, ["deriveBits"]),
      publicKeys: { sign: publicJwk(stored.publicKeys.sign), enc: publicJwk(stored.publicKeys.enc) },
    };
  }

  // 鍵の指紋（両端末の画面で一致を目視確認し、中継サーバーによる鍵のすり替えを検出する）
  async function fingerprint(publicKeys) {
    const canonical = JSON.stringify([publicJwk(publicKeys.sign).x, publicJwk(publicKeys.sign).y, publicJwk(publicKeys.enc).x, publicJwk(publicKeys.enc).y]);
    const hash = new Uint8Array(await subtle.digest("SHA-256", enc.encode(canonical)));
    const hex = [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    return hex.match(/.{4}/g).join(" ");
  }

  function samePublicKeys(a, b) {
    try { return JSON.stringify([publicJwk(a.sign), publicJwk(a.enc)]) === JSON.stringify([publicJwk(b.sign), publicJwk(b.enc)]); } catch { return false; }
  }

  function envelopeHeader(env) {
    return enc.encode(JSON.stringify(["dn-relay-v1", env.v, env.from, env.to, env.createdAt, env.epk.x, env.epk.y, env.salt, env.iv]));
  }

  async function deriveAesKey(privateKey, publicJwkValue, salt, from, to) {
    const peer = await subtle.importKey("jwk", publicJwk(publicJwkValue), ECDH, false, []);
    const bits = await subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, 256);
    const hkdfKey = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    return subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: enc.encode(`dn-relay-v1|${from}|${to}`) },
      hkdfKey, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
    );
  }

  // payload: { text, files: [{ name, type, data(base64) }] }
  async function encryptMessage({ payload, from, recipientKeys, senderSignPrivate, now = new Date() }) {
    const to = peerOf(from);
    const ephemeral = await subtle.generateKey(ECDH, true, ["deriveBits"]);
    const epk = publicJwk(await subtle.exportKey("jwk", ephemeral.publicKey));
    const salt = getRandom(16);
    const iv = getRandom(12);
    const env = { v: 1, from, to, createdAt: now.toISOString(), epk, salt: toB64(salt), iv: toB64(iv) };
    const header = envelopeHeader(env);
    const key = await deriveAesKey(ephemeral.privateKey, recipientKeys.enc, salt, from, to);
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: header }, key, enc.encode(JSON.stringify(payload))));
    const signed = new Uint8Array(header.length + ct.length);
    signed.set(header);
    signed.set(ct, header.length);
    const sig = await subtle.sign(SIGN_PARAMS, senderSignPrivate, signed);
    return { ...env, ct: toB64(ct), sig: toB64(sig) };
  }

  async function decryptMessage({ envelope, me, recipientEncPrivate, senderKeys }) {
    const env = typeof envelope === "string" ? JSON.parse(envelope) : envelope;
    if (!env || env.v !== 1 || env.to !== me || env.from !== peerOf(me)) throw new Error("宛先・送信元が一致しません。");
    const header = envelopeHeader(env);
    const ct = fromB64(env.ct);
    const signed = new Uint8Array(header.length + ct.length);
    signed.set(header);
    signed.set(ct, header.length);
    const verifyKey = await subtle.importKey("jwk", publicJwk(senderKeys.sign), SIGN, false, ["verify"]);
    if (!(await subtle.verify(SIGN_PARAMS, verifyKey, fromB64(env.sig), signed))) throw new Error("送信元の署名が検証できません。");
    const key = await deriveAesKey(recipientEncPrivate, env.epk, fromB64(env.salt), env.from, env.to);
    let plain;
    try {
      plain = await subtle.decrypt({ name: "AES-GCM", iv: fromB64(env.iv), additionalData: header }, key, ct);
    } catch {
      throw new Error("復号に失敗しました。");
    }
    return { createdAt: env.createdAt, payload: JSON.parse(dec.decode(plain)) };
  }

  // 中継サーバーへのリクエスト署名（本文は対象外: メッセージ本体は送信者署名で保護される）
  function requestCanonical(method, pathWithQuery, time, nonce, device) {
    return `DNRELAY1\n${device}\n${method.toUpperCase()}\n${pathWithQuery}\n${time}\n${nonce}`;
  }

  async function signRequest({ signPrivate, device, method, pathWithQuery, now = Date.now() }) {
    const time = String(Math.floor(now / 1000));
    const nonce = [...getRandom(16)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const sig = await subtle.sign(SIGN_PARAMS, signPrivate, enc.encode(requestCanonical(method, pathWithQuery, time, nonce, device)));
    return { "X-DN-Device": device, "X-DN-Time": time, "X-DN-Nonce": nonce, "X-DN-Sig": toB64(sig) };
  }

  async function verifyRequestSignature({ publicKeys, device, method, pathWithQuery, time, nonce, sig }) {
    const key = await subtle.importKey("jwk", publicJwk(publicKeys.sign), SIGN, false, ["verify"]);
    return subtle.verify(SIGN_PARAMS, key, fromB64(sig), enc.encode(requestCanonical(method, pathWithQuery, time, nonce, device)));
  }

  const api = {
    DEVICES, peerOf, toB64, fromB64, publicJwk,
    generateDeviceKeys, exportPrivateKeys, importPrivateKeys, fingerprint, samePublicKeys,
    encryptMessage, decryptMessage, signRequest, verifyRequestSignature,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.E2ECrypto = api;
})(globalThis);
