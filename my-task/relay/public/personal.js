// 私用デバイス用ページ: 鍵は IndexedDB に「取り出し不可」の CryptoKey として保存する
(() => {
  "use strict";
  const C = window.E2ECrypto;
  const DEVICE = "personal";
  const MAX_FILES = 10;
  const MAX_BYTES = 5 * 1024 * 1024;
  const $ = (id) => document.getElementById(id);
  const statusEl = $("status");
  let keys = null;
  let peerKeys = null;

  function setStatus(message, kind) {
    statusEl.textContent = message;
    statusEl.className = kind || "";
  }

  // --- IndexedDB ---
  function db() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("daily-notes-relay", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("kv");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function idbGet(key) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const request = database.transaction("kv").objectStore("kv").get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function idbSet(key, value) {
    const database = await db();
    return new Promise((resolve, reject) => {
      const tx = database.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // --- 中継サーバー ---
  async function relay(method, path, body) {
    const headers = await C.signRequest({ signPrivate: keys.signPrivate, device: DEVICE, method, pathWithQuery: path });
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(path, { method, headers, body, credentials: "omit", cache: "no-store" });
    const text = await response.text();
    if (!response.ok) {
      let message = `エラー (${response.status})`;
      try { message = JSON.parse(text).error || message; } catch { /* ignore */ }
      throw Object.assign(new Error(message), { status: response.status });
    }
    return text;
  }

  async function loadPeer() {
    let data;
    try {
      data = JSON.parse(await relay("GET", "/v1/peer"));
    } catch (error) {
      if (error.status === 404) { $("peer-fingerprint").textContent = "（業務PCは未ペアリング）"; peerKeys = null; return; }
      throw error;
    }
    const pinned = await idbGet("peerKeys");
    if (pinned && !C.samePublicKeys(pinned, data.keys)) {
      peerKeys = null;
      $("peer-fingerprint").textContent = "⚠ 不一致";
      throw new Error("業務PCの鍵が以前と変わっています。中継サーバーが改ざんされた可能性があるため、送受信を停止しました。");
    }
    if (!pinned) await idbSet("peerKeys", data.keys);
    peerKeys = data.keys;
    $("peer-fingerprint").textContent = await C.fingerprint(peerKeys);
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
      reader.onerror = () => reject(new Error(`${file.name} を読み込めませんでした。`));
      reader.readAsDataURL(file);
    });
  }

  async function send() {
    if (!peerKeys) return setStatus("業務PCの鍵が確認できないため送信できません。", "error");
    const files = [...$("files").files];
    const text = $("text").value;
    if (files.length > MAX_FILES) return setStatus(`添付は${MAX_FILES}件までです。`, "error");
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES) return setStatus("添付ファイルの合計が5MBを超えています。", "error");
    if (!text.trim() && !files.length) return setStatus("メモか添付ファイルを入力してください。", "error");
    $("send-button").disabled = true;
    setStatus("暗号化して送信中…");
    try {
      const payload = { text, files: await Promise.all(files.map(async (file) => ({ name: file.name, type: file.type, data: await readAsBase64(file) }))) };
      const envelope = await C.encryptMessage({ payload, from: DEVICE, recipientKeys: peerKeys, senderSignPrivate: keys.signPrivate });
      await relay("POST", "/v1/messages", JSON.stringify(envelope));
      $("text").value = "";
      $("files").value = "";
      setStatus(`送信しました（${new Date().toLocaleString("ja-JP")}）`, "ok");
    } catch (error) {
      setStatus(error.message, "error");
    } finally {
      $("send-button").disabled = false;
    }
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    children.forEach((child) => node.append(child));
    return node;
  }

  async function loadReceived() {
    const container = $("received");
    if (!peerKeys) { container.replaceChildren(el("p", { className: "empty", textContent: "業務PCの鍵が確認できません。" })); return; }
    const { messages } = JSON.parse(await relay("GET", "/v1/messages"));
    const items = [];
    for (const message of messages.sort((a, b) => (a.id < b.id ? 1 : -1))) {
      const deleteBtn = el("button", { className: "danger", textContent: "削除" });
      deleteBtn.addEventListener("click", async () => {
        if (!confirm("削除しますか？（中継サーバーからも消えます）")) return;
        await relay("POST", `/v1/messages/${message.id}/delete`, "{}");
        await loadReceived();
      });
      try {
        const envelope = await relay("GET", `/v1/messages/${message.id}`);
        const { createdAt, payload } = await C.decryptMessage({ envelope, me: DEVICE, recipientEncPrivate: keys.encPrivate, senderKeys: peerKeys });
        const files = (payload.files || []).map((file) => {
          const blob = new Blob([C.fromB64(file.data)], { type: "application/octet-stream" });
          return el("li", {}, [el("a", { href: URL.createObjectURL(blob), download: String(file.name || "attachment"), textContent: `📎 ${file.name}` })]);
        });
        items.push(el("article", { className: "item" }, [
          el("div", { className: "item-date", textContent: new Date(createdAt).toLocaleString("ja-JP") }),
          el("pre", { className: "item-text", textContent: payload.text || "（本文なし）" }),
          files.length ? el("ul", {}, files) : "",
          deleteBtn,
        ]));
      } catch (error) {
        items.push(el("article", { className: "item" }, [el("p", { textContent: `⚠ 読み込めないメッセージ: ${error.message}` }), deleteBtn]));
      }
    }
    container.replaceChildren(...(items.length ? items : [el("p", { className: "empty", textContent: "届いているものはありません。" })]));
  }

  async function showMain() {
    $("pair-section").hidden = true;
    $("main-section").hidden = false;
    $("my-fingerprint").textContent = await C.fingerprint(keys.publicKeys);
    try {
      await loadPeer();
      await loadReceived();
      setStatus("");
    } catch (error) {
      setStatus(error.message, "error");
    }
  }

  $("pair-button").addEventListener("click", async () => {
    $("pair-button").disabled = true;
    try {
      const generated = await C.generateDeviceKeys({ extractable: false });
      const response = await fetch("/v1/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device: DEVICE, code: $("pair-code").value, keys: generated.publicKeys }),
        credentials: "omit",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `ペアリングに失敗しました (${response.status})`);
      await idbSet("keys", generated);
      keys = generated;
      $("pair-code").value = "";
      await showMain();
    } catch (error) {
      setStatus(error.message, "error");
    } finally {
      $("pair-button").disabled = false;
    }
  });
  $("send-button").addEventListener("click", send);
  $("refresh-button").addEventListener("click", () => showMain());

  (async () => {
    if (!window.crypto?.subtle || !window.indexedDB) return setStatus("このブラウザは暗号化機能に対応していません。", "error");
    keys = await idbGet("keys");
    if (keys) await showMain();
    else $("pair-section").hidden = false;
  })();
})();
