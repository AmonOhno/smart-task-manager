// 業務PC用 受信ページ（受信のみ）
// 「メモを受信」→ Windows Hello 認証 → 中継サーバーから暗号文を取得 → 署名検証・復号 → 画面に表示
// 本文はコピー、添付はブラウザの通常ダウンロード（ダウンロードフォルダ）。中継サーバーからは「削除」を押したときに消す
(() => {
  "use strict";
  const C = window.E2ECrypto;
  const F = window.InboxFiles;
  const { createStore, relay, postJson, loadPeerKeys, el } = window.RelayClient;
  const DEVICE = "work";
  const store = createStore("daily-notes-relay-work");
  const $ = (id) => document.getElementById(id);
  let keys = null;
  let session = null;
  let objectUrls = [];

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

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  async function copyText(text, button) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // クリップボード API が使えない場合は一時的なテキストエリアでコピー
      const area = el("textarea", { value: text });
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    button.textContent = "✓ コピーしました";
    setTimeout(() => { button.textContent = "本文をコピー"; }, 1500);
  }

  // --- Windows Hello 認証 → 短命セッション（10分） ---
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

  function renderItem(message, { createdAt, payload }) {
    const text = typeof payload.text === "string" ? payload.text : "";
    const files = Array.isArray(payload.files) ? payload.files.slice(0, 10) : [];
    const names = F.attachmentNames(files.map((file) => file.name));
    const copyBtn = el("button", { textContent: "本文をコピー", disabled: !text });
    const deleteBtn = el("button", { className: "danger", textContent: "削除" });
    copyBtn.addEventListener("click", () => copyText(text, copyBtn));

    const links = files.map((file, i) => {
      let bytes;
      try { bytes = C.fromB64(String(file.data || "")); } catch { return el("li", { textContent: `⚠ ${names[i]}（読み込めません）` }); }
      // 外部から持ち込まれたファイルなので、ブラウザで開かず必ずダウンロードさせる
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      objectUrls.push(url);
      return el("li", {}, [el("a", { href: url, download: names[i], textContent: `📎 ${names[i]}` }), ` (${formatSize(bytes.length)})`]);
    });

    const article = el("article", { className: "item" }, [
      el("div", { className: "item-date", textContent: `送信 ${new Date(createdAt).toLocaleString("ja-JP")}` }),
      el("pre", { className: "item-text", textContent: text || "（本文なし）" }),
      links.length ? el("ul", {}, links) : "",
      el("div", { className: "actions" }, [copyBtn, deleteBtn]),
    ]);

    deleteBtn.addEventListener("click", async () => {
      if (!confirm("このメモを中継サーバーから削除しますか？（コピー・ダウンロードが済んでいることを確認してください）")) return;
      deleteBtn.disabled = true;
      try {
        await relay({ keys, device: DEVICE, method: "POST", path: `/v1/messages/${message.id}/delete`, body: "{}", session });
        article.remove();
        if (!$("results").querySelector(".item")) setStatus("すべて削除しました。", "ok");
      } catch (error) {
        deleteBtn.disabled = false;
        setStatus(error.status === 401 ? "認証の有効期限（10分）が切れました。もう一度「メモを受信」を押してください。" : error.message, "error");
      }
    });
    return article;
  }

  async function receive() {
    $("receive-button").disabled = true;
    objectUrls.forEach((url) => URL.revokeObjectURL(url));
    objectUrls = [];
    $("results").replaceChildren();
    try {
      setStatus("私用デバイスの鍵を確認中…");
      const senderKeys = await loadPeerKeys({ store, keys, device: DEVICE });
      $("peer-fingerprint").textContent = await C.fingerprint(senderKeys);
      setStatus("Windows Hello で認証してください…");
      session = await authenticate();
      setStatus("受信中…");
      const { messages } = JSON.parse(await relay({ keys, device: DEVICE, method: "GET", path: "/v1/messages", session }));
      const items = [];
      let failed = 0;
      for (const message of messages.sort((a, b) => (a.id < b.id ? 1 : -1))) {
        try {
          const envelope = await relay({ keys, device: DEVICE, method: "GET", path: `/v1/messages/${message.id}`, session });
          items.push(renderItem(message, await C.decryptMessage({ envelope, me: DEVICE, recipientEncPrivate: keys.encPrivate, senderKeys })));
        } catch (error) {
          failed++;
          items.push(el("p", { className: "error", textContent: `⚠ 読み込めないメモ（${message.id}）: ${error.message}` }));
        }
      }
      $("results").replaceChildren(...items);
      if (!messages.length) setStatus("新しいメモはありません。", "ok");
      else setStatus(`${messages.length - failed}件のメモがあります。コピー・ダウンロードが済んだら「削除」で中継サーバーから消してください（未削除のものは30日で自動削除）。`, failed ? "error" : "ok");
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
      setStatus("ペアリングしました。", "ok");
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
    const pinned = await store.get("peerKeys");
    if (pinned) $("peer-fingerprint").textContent = await C.fingerprint(pinned);
  }

  $("pair-button").addEventListener("click", pair);
  $("receive-button").addEventListener("click", receive);

  (async () => {
    if (!window.crypto?.subtle || !window.indexedDB || !window.PublicKeyCredential) return setStatus("このブラウザは必要な機能（暗号化・Windows Hello）に対応していません。", "error");
    keys = await store.get("keys");
    if (keys) await showMain();
    else $("pair-section").hidden = false;
  })();
})();
