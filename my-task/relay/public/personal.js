// 私用デバイス用ページ（送信のみ）。鍵は IndexedDB に「取り出し不可」の CryptoKey として保存する
(() => {
  "use strict";
  const C = window.E2ECrypto;
  const { createStore, relay, postJson, loadPeerKeys } = window.RelayClient;
  const DEVICE = "personal";
  const MAX_FILES = 10;
  const MAX_BYTES = 5 * 1024 * 1024;
  const store = createStore("daily-notes-relay-personal");
  const $ = (id) => document.getElementById(id);
  let keys = null;
  let peerKeys = null;

  function setStatus(message, kind) {
    $("status").textContent = message;
    $("status").className = kind || "";
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
      reader.onerror = () => reject(new Error(`${file.name} を読み込めませんでした。`));
      reader.readAsDataURL(file);
    });
  }

  async function showMain() {
    $("pair-section").hidden = true;
    $("main-section").hidden = false;
    $("my-fingerprint").textContent = await C.fingerprint(keys.publicKeys);
    try {
      peerKeys = await loadPeerKeys({ store, keys, device: DEVICE });
      $("peer-fingerprint").textContent = await C.fingerprint(peerKeys);
      setStatus("");
    } catch (error) {
      peerKeys = null;
      $("peer-fingerprint").textContent = error.status === 404 ? "（業務PCは未ペアリング）" : "⚠ 確認できません";
      setStatus(error.status === 404 ? "業務PCのペアリングが終わると送信できます。" : error.message, "error");
    }
  }

  $("pair-button").addEventListener("click", async () => {
    $("pair-button").disabled = true;
    try {
      const generated = await C.generateDeviceKeys({ extractable: false });
      await postJson("/v1/pair", { device: DEVICE, code: $("pair-code").value, keys: generated.publicKeys });
      await store.set("keys", generated);
      keys = generated;
      $("pair-code").value = "";
      await showMain();
    } catch (error) {
      setStatus(error.message, "error");
    } finally {
      $("pair-button").disabled = false;
    }
  });

  $("send-button").addEventListener("click", async () => {
    if (!peerKeys) await showMain();
    if (!peerKeys) return;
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
      await relay({ keys, device: DEVICE, method: "POST", path: "/v1/messages", body: JSON.stringify(envelope) });
      $("text").value = "";
      $("files").value = "";
      setStatus(`送信しました（${new Date().toLocaleString("ja-JP")}）`, "ok");
    } catch (error) {
      setStatus(error.message, "error");
    } finally {
      $("send-button").disabled = false;
    }
  });

  (async () => {
    if (!window.crypto?.subtle || !window.indexedDB) return setStatus("このブラウザは暗号化機能に対応していません。", "error");
    keys = await store.get("keys");
    if (keys) await showMain();
    else $("pair-section").hidden = false;
  })();
})();
