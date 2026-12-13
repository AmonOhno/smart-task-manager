// WebAuthn（Windows Hello / パスキー）の最小検証実装。WebCrypto のみ使用（Workers / Node 共通）
const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64urlEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < u8.length; i += 0x8000) binary += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("base64url が不正です。");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

// --- 最小 CBOR デコーダ ---
export function decodeCbor(buf, offset = 0) {
  if (offset >= buf.length) throw new Error("CBOR が途中で終わっています。");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const initial = buf[offset++];
  const major = initial >> 5;
  const info = initial & 0x1f;
  let length;
  if (info < 24) length = info;
  else if (info === 24) { length = buf[offset]; offset += 1; }
  else if (info === 25) { length = view.getUint16(offset); offset += 2; }
  else if (info === 26) { length = view.getUint32(offset); offset += 4; }
  else throw new Error("未対応の CBOR 形式です。");
  const need = (n) => { if (offset + n > buf.length) throw new Error("CBOR が途中で終わっています。"); };
  switch (major) {
    case 0: return { value: length, offset };
    case 1: return { value: -1 - length, offset };
    case 2: need(length); return { value: buf.subarray(offset, offset + length), offset: offset + length };
    case 3: need(length); return { value: dec.decode(buf.subarray(offset, offset + length)), offset: offset + length };
    case 4: {
      const items = [];
      for (let i = 0; i < length; i++) { const r = decodeCbor(buf, offset); items.push(r.value); offset = r.offset; }
      return { value: items, offset };
    }
    case 5: {
      const map = new Map();
      for (let i = 0; i < length; i++) {
        const k = decodeCbor(buf, offset);
        const v = decodeCbor(buf, k.offset);
        map.set(k.value, v.value);
        offset = v.offset;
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

function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw new Error("公開鍵の形式が不正です。");
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) return { alg, jwk: { kty: "EC", crv: "P-256", x: b64urlEncode(cose.get(-2)), y: b64urlEncode(cose.get(-3)) } };
  if (kty === 3 && alg === -257) return { alg, jwk: { kty: "RSA", n: b64urlEncode(cose.get(-1)), e: b64urlEncode(cose.get(-2)) } };
  throw new Error("未対応の公開鍵アルゴリズムです（ES256 / RS256 のみ）。");
}

function importKey({ alg, jwk }) {
  if (alg === -7) return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  if (alg === -257) return crypto.subtle.importKey("jwk", { ...jwk, alg: "RS256" }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  throw new Error("未対応の公開鍵アルゴリズムです。");
}

// WebAuthn の ES256 署名は DER。WebCrypto は r||s（各32バイト）を要求する
function derToRaw(der) {
  if (der[0] !== 0x30) throw new Error("署名形式が不正です。");
  let offset = 2;
  if (der[1] & 0x80) offset = 2 + (der[1] & 0x7f);
  const readInt = () => {
    if (der[offset] !== 0x02) throw new Error("署名形式が不正です。");
    const len = der[offset + 1];
    let value = der.subarray(offset + 2, offset + 2 + len);
    offset += 2 + len;
    while (value.length > 32 && value[0] === 0) value = value.subarray(1);
    if (value.length > 32) throw new Error("署名形式が不正です。");
    const out = new Uint8Array(32);
    out.set(value, 32 - value.length);
    return out;
  };
  return concat(readInt(), readInt());
}

function parseAuthData(authData) {
  if (authData.length < 37) throw new Error("authenticatorData が短すぎます。");
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
  const result = { rpIdHash: authData.subarray(0, 32), flags: authData[32], signCount: view.getUint32(33) };
  if (result.flags & 0x40) {
    let offset = 37 + 16;
    const idLength = view.getUint16(offset);
    offset += 2;
    if (offset + idLength > authData.length) throw new Error("credentialId が不正です。");
    result.credentialId = authData.subarray(offset, offset + idLength);
    result.credentialPublicKey = decodeCbor(authData, offset + idLength).value;
  }
  return result;
}

function checkClientData(clientDataJSON, type, challenge, origin) {
  let data;
  try { data = JSON.parse(dec.decode(clientDataJSON)); } catch { throw new Error("clientDataJSON が不正です。"); }
  if (data.type !== type) throw new Error("認証種別が一致しません。");
  if (typeof data.challenge !== "string" || data.challenge !== challenge) throw new Error("チャレンジが一致しません。");
  if (data.origin !== origin) throw new Error("オリジンが一致しません。");
}

async function checkAuthData(parsed, rpId) {
  if (!equalBytes(parsed.rpIdHash, await sha256(enc.encode(rpId)))) throw new Error("RP ID が一致しません。");
  if (!(parsed.flags & 0x01)) throw new Error("ユーザー操作が確認できません。");
  if (!(parsed.flags & 0x04)) throw new Error("生体認証/PIN による本人確認が必要です。");
}

export function challengeOf(credential) {
  try {
    return JSON.parse(dec.decode(b64urlDecode(credential?.response?.clientDataJSON))).challenge;
  } catch {
    return null;
  }
}

export async function verifyRegistration({ credential, challenge, origin, rpId }) {
  const response = credential?.response || {};
  checkClientData(b64urlDecode(response.clientDataJSON), "webauthn.create", challenge, origin);
  const attestation = decodeCbor(b64urlDecode(response.attestationObject)).value;
  if (!(attestation instanceof Map) || !(attestation.get("authData") instanceof Uint8Array)) throw new Error("attestationObject が不正です。");
  const parsed = parseAuthData(attestation.get("authData"));
  await checkAuthData(parsed, rpId);
  if (!parsed.credentialId) throw new Error("認証情報が含まれていません。");
  const key = coseToJwk(parsed.credentialPublicKey);
  await importKey(key);
  return { id: b64urlEncode(parsed.credentialId), ...key, signCount: parsed.signCount };
}

export async function verifyAuthentication({ credential, stored, challenge, origin, rpId }) {
  const response = credential?.response || {};
  if (credential?.id !== stored.id) throw new Error("未登録の認証器です。");
  const clientDataJSON = b64urlDecode(response.clientDataJSON);
  checkClientData(clientDataJSON, "webauthn.get", challenge, origin);
  const authData = b64urlDecode(response.authenticatorData);
  const parsed = parseAuthData(authData);
  await checkAuthData(parsed, rpId);
  const signed = concat(authData, await sha256(clientDataJSON));
  let signature = b64urlDecode(response.signature);
  const key = await importKey(stored);
  if (stored.alg === -7) {
    signature = derToRaw(signature);
    if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, signed))) throw new Error("署名の検証に失敗しました。");
  } else if (!(await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, signature, signed))) {
    throw new Error("署名の検証に失敗しました。");
  }
  if ((parsed.signCount !== 0 || stored.signCount !== 0) && parsed.signCount <= stored.signCount) throw new Error("署名カウンタが不正です（認証器の複製の疑い）。");
  return { signCount: parsed.signCount };
}
