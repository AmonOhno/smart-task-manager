// 業務PC用 受信ページ（受信のみ）
// 「メモを受信」→ Windows Hello 認証 → 中継サーバーから暗号文を取得 → 署名検証・復号 → 保存先フォルダへ書き出し → 中継サーバーから削除
(() => {
  "use strict";
  const C = window.E2ECrypto;
  const F = window.InboxFiles;
  const { createStore, relay, postJson, loadPeerKeys, el } = window.RelayClient;
  const DEVICE = "work";
  const store = createStore("daily-notes-relay-work");
  const $ = (id) => document.getElementById(id);
  let keys = null;

  const toBuffer = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const toB64url = (buf) => C.toB64(new Uint8Array(buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  function setStatus(message, kind) {
    $("status").textContent = message;
    $("status").className = kind || "";
  }

  function webauthnError(error) {
    if (error.name === "NotAllowedError") return "Windows Hello の認証がキャンセルされたか、タイムアウトしました。";
    if (error.name === "InvalidStateError") return "この PC の認証器は登録済みです。";
    return error.message;
  }

  // --- 保存先フォルダ ---
  async function pickFolder() {
    if (!window.showDirectoryPicker) throw new Error("このブラウザはフォルダへの保存に対応していません（Edge / Chrome を使用してください）。");
    const handle = await window.showDirectoryPicker({ id: "daily-notes-inbox", mode: "readwrite" });
    await store.set("folder", handle);
    $("folder-name").textContent = handle.name;
    return handle;
  }

  async function folderWithPermission() {
    let handle = await store.get("folder");
    if (!handle) handle = await pickFolder();
    const options = { mode: "readwrite" };
    if ((await handle.queryPermission(options)) !== "granted" && (await handle.requestPermission(options)) !== "granted") {
      throw new Error("保存先フォルダへの書き込みが許可されませんでした。");
    }
    return handle;
  }

  async function writeFile(dir, name, data) {
    const file = await dir.getFileHandle(name, { create: true });
    const writable = await file.createWritable();
    await writable.write(data);
    await writable.close();
  }

  async function saveItem(folder, id, { createdAt, payload }) {
    const files = Array.isArray(payload.files) ? payload.files.slice(0, 10) : [];
    const names = F.attachmentNames(files.map((file) => file.name));
    let dirName = F.folderName(createdAt, id);
    // 同名フォルダがあれば別名にする（上書きしない）
    for (let i = 2; ; i++) {
      try { await folder.getDirectoryHandle(dirName); } catch { break; }
      dirName = `${F.folderName(createdAt, id)}_${i}`;
    }
    const dir = await folder.getDirectoryHandle(dirName, { create: true });
    const text = typeof payload.text === "string" ? payload.text : "";
    await writeFile(dir, "memo.md", F.memoMarkdown({ text, createdAt, receivedAt: new Date().toISOString(), attachments: names }));
    for (let i = 0; i < files.length; i++) await writeFile(dir, names[i], C.fromB64(String(files[i].data || "")));
    return { dirName, text, attachments: names };
  }

  // --- Windows Hello 認証 → 短命セッション ---
  async function authenticate() {
    const options = JSON.parse(await relay({ keys, device: DEVICE, method: "POST", path: "/v1/auth/options", body: "{}" }));
    const credential = await navigator.credentials.get({
      publicKey: { ...options, challenge: toBuffer(options.challenge), allowCredentials: options.allowCredentials.map((c) => ({ ...c, id: toBuffer(c.id) })) },
    });
    const result = JSON.parse(await relay({
      keys, device: DEVICE, method: "POST", path: "/v1/auth/verify",
      body: JSON.stringify({ credential: {
        id: credential.id,
        response: {
          clientDataJSON: toB64url(credential.response.clientDataJSON),
          authenticatorData: toB64url(credential.response.authenticatorData),
          signature: toB64url(credential.response.signature),
        },
      } }),
    }));
    return result.token;
  }

  function renderResults(saved, failed) {
    const items = saved.map((item) => el("article", { className: "item" }, [
      el("div", { className: "item-date", textContent: `保存先: ${item.dirName}` }),
      el("pre", { className: "item-text", textContent: item.text || "（本文なし）" }),
      item.attachments.length ? el("ul", {}, item.attachments.map((name) => el("li", { textContent: `📎 ${name}` }))) : "",
    ]));
    const failures = failed.map((message) => el("p", { className: "error", textContent: `⚠ ${message}` }));
    $("results").replaceChildren(...items, ...failures);
  }

  async function receive() {
    $("receive-button").disabled = true;
    $("results").replaceChildren();
    try {
      setStatus("保存先フォルダを確認中…");
      const folder = await folderWithPermission();
      setStatus("私用デバイスの鍵を確認中…");
      const senderKeys = await loadPeerKeys({ store, keys, device: DEVICE });
      $("peer-fingerprint").textContent = await C.fingerprint(senderKeys);
      setStatus("Windows Hello で認証してください…");
      const session = await authenticate();
      setStatus("受信中…");
      const { messages } = JSON.parse(await relay({ keys, device: DEVICE, method: "GET", path: "/v1/messages", session }));
      const saved = [];
      const failed = [];
      for (const message of messages.sort((a, b) => (a.id < b.id ? -1 : 1))) {
        try {
          const envelope = await relay({ keys, device: DEVICE, method: "GET", path: `/v1/messages/${message.id}`, session });
          const decrypted = await C.decryptMessage({ envelope, me: DEVICE, recipientEncPrivate: keys.encPrivate, senderKeys });
          saved.push(await saveItem(folder, message.id, decrypted));
          await relay({ keys, device: DEVICE, method: "POST", path: `/v1/messages/${message.id}/delete`, body: "{}", session });
        } catch (error) {
          failed.push(`${message.id}: ${error.message}（中継サーバーに残しています）`);
        }
      }
      renderResults(saved, failed);
      setStatus(messages.length ? `${saved.length}件受信し、「${folder.name}」に保存しました。` : "新しいメモはありません。", failed.length ? "error" : "ok");
    } catch (error) {
      setStatus(webauthnError(error), "error");
    } finally {
      $("receive-button").disabled = false;
    }
  }

  async function pair() {
    $("pair-button").disabled = true;
    try {
      const code = $("pair-code").value;
      const options = await postJson("/v1/pair/options", { device: DEVICE, code });
      const credential = await navigator.credentials.create({
        publicKey: { ...options, challenge: toBuffer(options.challenge), user: { ...options.user, id: toBuffer(options.user.id) } },
      });
      const generated = await C.generateDeviceKeys({ extractable: false });
      await postJson("/v1/pair", {
        device: DEVICE, code, keys: generated.publicKeys,
        credential: { id: credential.id, response: { clientDataJSON: toB64url(credential.response.clientDataJSON), attestationObject: toB64url(credential.response.attestationObject) } },
      });
      await store.set("keys", generated);
      keys = generated;
      $("pair-code").value = "";
      await showMain();
      setStatus("ペアリングしました。「メモを受信」を押すと、初回は保存先フォルダを選択します。", "ok");
    } catch (error) {
      setStatus(webauthnError(error), "error");
    } finally {
      $("pair-button").disabled = false;
    }
  }

  async function showMain() {
    $("pair-section").hidden = true;
    $("main-section").hidden = false;
    $("my-fingerprint").textContent = await C.fingerprint(keys.publicKeys);
    const folder = await store.get("folder");
    if (folder) $("folder-name").textContent = folder.name;
    const pinned = await store.get("peerKeys");
    if (pinned) $("peer-fingerprint").textContent = await C.fingerprint(pinned);
  }

  $("pair-button").addEventListener("click", pair);
  $("receive-button").addEventListener("click", receive);
  $("folder-button").addEventListener("click", () => pickFolder().catch((error) => { if (error.name !== "AbortError") setStatus(error.message, "error"); }));

  (async () => {
    if (!window.crypto?.subtle || !window.indexedDB || !window.PublicKeyCredential) return setStatus("このブラウザは必要な機能（暗号化・Windows Hello）に対応していません。", "error");
    keys = await store.get("keys");
    if (keys) await showMain();
    else $("pair-section").hidden = false;
  })();
})();
