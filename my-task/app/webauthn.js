// WebAuthn (パスキー / Windows Hello) の最小サーバー実装。npm 依存なし。
// 受信箱（添付エリア）を読むためのデバイス認証に使う。
const crypto = require("crypto");

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

function fromB64url(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("base64url が不正です。");
  return Buffer.from(text, "base64url");
}

// --- 最小 CBOR デコーダ（WebAuthn で使う型のみ） ---
function decodeCbor(buf, offset = 0) {
  if (offset >= buf.length) throw new Error("CBOR が途中で終わっています。");
  const initial = buf[offset++];
  const major = initial >> 5;
  const info = initial & 0x1f;
  let length;
  if (info < 24) length = info;
  else if (info === 24) { length = buf.readUInt8(offset); offset += 1; }
  else if (info === 25) { length = buf.readUInt16BE(offset); offset += 2; }
  else if (info === 26) { length = buf.readUInt32BE(offset); offset += 4; }
  else if (info === 27) {
    const big = buf.readBigUInt64BE(offset); offset += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("CBOR の値が大きすぎます。");
    length = Number(big);
  } else throw new Error("未対応の CBOR 形式です。");

  switch (major) {
    case 0: return { value: length, offset };
    case 1: return { value: -1 - length, offset };
    case 2:
      if (offset + length > buf.length) throw new Error("CBOR が途中で終わっています。");
      return { value: buf.subarray(offset, offset + length), offset: offset + length };
    case 3:
      if (offset + length > buf.length) throw new Error("CBOR が途中で終わっています。");
      return { value: buf.toString("utf8", offset, offset + length), offset: offset + length };
    case 4: {
      const items = [];
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(buf, offset);
        items.push(item.value);
        offset = item.offset;
      }
      return { value: items, offset };
    }
    case 5: {
      const map = new Map();
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(buf, offset);
        const val = decodeCbor(buf, key.offset);
        map.set(key.value, val.value);
        offset = val.offset;
      }
      return { value: map, offset };
    }
    case 7:
      if (info === 20) return { value: false, offset };
      if (info === 21) return { value: true, offset };
      if (info === 22) return { value: null, offset };
      throw new Error("未対応の CBOR 値です。");
    default:
      throw new Error("未対応の CBOR 形式です。");
  }
}

// COSE 公開鍵 → JWK（ES256 / RS256 のみ）
function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw new Error("公開鍵の形式が不正です。");
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    return { alg, jwk: { kty: "EC", crv: "P-256", x: b64url(cose.get(-2)), y: b64url(cose.get(-3)) } };
  }
  if (kty === 3 && alg === -257) {
    return { alg, jwk: { kty: "RSA", n: b64url(cose.get(-1)), e: b64url(cose.get(-2)) } };
  }
  throw new Error("未対応の公開鍵アルゴリズムです。");
}

function parseAuthData(authData) {
  if (authData.length < 37) throw new Error("authenticatorData が短すぎます。");
  const result = {
    rpIdHash: authData.subarray(0, 32),
    flags: authData[32],
    signCount: authData.readUInt32BE(33),
  };
  result.userPresent = Boolean(result.flags & 0x01);
  result.userVerified = Boolean(result.flags & 0x04);
  if (result.flags & 0x40) {
    let offset = 37 + 16; // aaguid
    const idLength = authData.readUInt16BE(offset);
    offset += 2;
    if (offset + idLength > authData.length) throw new Error("credentialId が不正です。");
    result.credentialId = authData.subarray(offset, offset + idLength);
    offset += idLength;
    result.credentialPublicKey = decodeCbor(authData, offset).value;
  }
  return result;
}

function checkClientData(clientDataJSON, type, expectedChallenge, expectedOrigin) {
  let clientData;
  try { clientData = JSON.parse(clientDataJSON.toString("utf8")); } catch { throw new Error("clientDataJSON が不正です。"); }
  if (clientData.type !== type) throw new Error("認証種別が一致しません。");
  if (typeof clientData.challenge !== "string" || clientData.challenge !== expectedChallenge) throw new Error("チャレンジが一致しません。");
  if (clientData.origin !== expectedOrigin) throw new Error("オリジンが一致しません。");
  return clientData;
}

function checkAuthData(parsed, rpId) {
  const expected = crypto.createHash("sha256").update(rpId).digest();
  if (!crypto.timingSafeEqual(parsed.rpIdHash, expected)) throw new Error("RP ID が一致しません。");
  if (!parsed.userPresent) throw new Error("ユーザー操作が確認できません。");
  if (!parsed.userVerified) throw new Error("生体認証/PIN による本人確認が必要です。");
}

function verifyRegistration({ credential, expectedChallenge, expectedOrigin, rpId }) {
  const response = credential?.response || {};
  const clientDataJSON = fromB64url(response.clientDataJSON);
  checkClientData(clientDataJSON, "webauthn.create", expectedChallenge, expectedOrigin);
  const attestation = decodeCbor(fromB64url(response.attestationObject)).value;
  if (!(attestation instanceof Map) || !Buffer.isBuffer(attestation.get("authData"))) throw new Error("attestationObject が不正です。");
  const parsed = parseAuthData(attestation.get("authData"));
  checkAuthData(parsed, rpId);
  if (!parsed.credentialId) throw new Error("認証情報が含まれていません。");
  const { alg, jwk } = coseToJwk(parsed.credentialPublicKey);
  crypto.createPublicKey({ key: jwk, format: "jwk" }); // 鍵として読み込めることを確認
  return { id: b64url(parsed.credentialId), alg, jwk, signCount: parsed.signCount };
}

function verifyAuthentication({ credential, stored, expectedChallenge, expectedOrigin, rpId }) {
  const response = credential?.response || {};
  const clientDataJSON = fromB64url(response.clientDataJSON);
  checkClientData(clientDataJSON, "webauthn.get", expectedChallenge, expectedOrigin);
  const authData = fromB64url(response.authenticatorData);
  const parsed = parseAuthData(authData);
  checkAuthData(parsed, rpId);
  const signed = Buffer.concat([authData, crypto.createHash("sha256").update(clientDataJSON).digest()]);
  const key = crypto.createPublicKey({ key: stored.jwk, format: "jwk" });
  if (!crypto.verify("sha256", signed, key, fromB64url(response.signature))) throw new Error("署名の検証に失敗しました。");
  if (parsed.signCount !== 0 || stored.signCount !== 0) {
    if (parsed.signCount <= stored.signCount) throw new Error("署名カウンタが不正です（認証器の複製の疑い）。");
  }
  return { signCount: parsed.signCount };
}

module.exports = { b64url, fromB64url, decodeCbor, parseAuthData, verifyRegistration, verifyAuthentication };
