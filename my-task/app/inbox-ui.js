// 受信箱（添付エリア）UI: 業務PC上で WebAuthn デバイス認証を行ってから、中継サーバー経由で私用デバイスと送受信する
(() => {
  "use strict";
  const openBtn = document.getElementById("inbox-open");
  const overlay = document.getElementById("inbox-overlay");
  const body = document.getElementById("inbox-body");
  const closeBtn = document.getElementById("inbox-close");
  if (!openBtn || !overlay || !body) return;

  const toBuffer = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const toB64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    children.forEach((child) => node.append(child));
    return node;
  }

  async function api(url, data) {
    const options = data === undefined
      ? { credentials: "same-origin" }
      : { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) };
    const response = await fetch(url, options);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error || `エラー (${response.status})`), { status: response.status });
    return result;
  }

  function message(text, isError) {
    return el("p", { className: `inbox-message${isError ? " error" : ""}`, textContent: text });
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  async function registerDevice(setupCode, label) {
    const options = await api("/api/inbox/register/options", { setupCode });
    const credential = await navigator.credentials.create({
      publicKey: {
        ...options,
        challenge: toBuffer(options.challenge),
        user: { ...options.user, id: toBuffer(options.user.id) },
        excludeCredentials: options.excludeCredentials.map((c) => ({ ...c, id: toBuffer(c.id) })),
      },
    });
    await api("/api/inbox/register/verify", {
      label,
      credential: {
        id: credential.id,
        response: {
          clientDataJSON: toB64url(credential.response.clientDataJSON),
          attestationObject: toB64url(credential.response.attestationObject),
        },
      },
    });
  }

  async function login() {
    const options = await api("/api/inbox/login/options", {});
    const credential = await navigator.credentials.get({
      publicKey: { ...options, challenge: toBuffer(options.challenge), allowCredentials: options.allowCredentials.map((c) => ({ ...c, id: toBuffer(c.id) })) },
    });
    await api("/api/inbox/login/verify", {
      credential: {
        id: credential.id,
        response: {
          clientDataJSON: toB64url(credential.response.clientDataJSON),
          authenticatorData: toB64url(credential.response.authenticatorData),
          signature: toB64url(credential.response.signature),
        },
      },
    });
  }

  function webauthnError(error) {
    if (error.name === "NotAllowedError") return "認証がキャンセルされたか、タイムアウトしました。";
    if (error.name === "InvalidStateError") return "このデバイスは登録済みです。";
    return error.message;
  }

  function renderRegister(status, notice) {
    const code = el("input", { type: "text", placeholder: "XXXXX-XXXXX", autocomplete: "off", spellcheck: false });
    const label = el("input", { type: "text", placeholder: "業務PC", value: "業務PC" });
    const button = el("button", { className: "primary", textContent: "このデバイスを登録（Windows Hello）" });
    const result = el("div");
    button.addEventListener("click", async () => {
      button.disabled = true;
      result.replaceChildren();
      try {
        await registerDevice(code.value, label.value);
        await refresh();
      } catch (error) {
        result.replaceChildren(message(webauthnError(error), true));
        button.disabled = false;
      }
    });
    body.replaceChildren(
      notice || "",
      message(status.registered
        ? "別のデバイス（認証器）を追加登録します。"
        : "受信箱を閲覧するデバイスを登録します。サーバーを起動したコンソールに表示されている「受信箱デバイス登録コード」を入力してください。"),
      el("label", { textContent: "登録コード" }, [code]),
      el("label", { textContent: "デバイス名" }, [label]),
      el("div", { className: "inbox-actions" }, [button]),
      result,
    );
  }

  function renderLogin(status) {
    const button = el("button", { className: "primary", textContent: "デバイス認証して開く（Windows Hello）" });
    const addDevice = el("button", { textContent: "デバイスを追加登録" });
    const result = el("div");
    button.addEventListener("click", async () => {
      button.disabled = true;
      result.replaceChildren();
      try {
        await login();
        await refresh();
      } catch (error) {
        result.replaceChildren(message(webauthnError(error), true));
        button.disabled = false;
      }
    });
    addDevice.addEventListener("click", () => renderRegister(status));
    body.replaceChildren(
      message(`受信箱の閲覧にはデバイス認証が必要です（登録済みデバイス: ${status.registered}台）。`),
      el("div", { className: "inbox-actions" }, [button, addDevice]),
      result,
    );
  }

  // 外部から来た本文は HTML として描画されないよう、内容より長いフェンスのコードブロックに入れる
  function quoteExternal(text, createdAt) {
    const longestRun = Math.max(0, ...(text.match(/`+/g) || []).map((run) => run.length));
    const fence = "`".repeat(Math.max(3, longestRun + 1));
    return `受信箱から (${new Date(createdAt).toLocaleString("ja-JP")}):\n${fence}text\n${text}\n${fence}\n`;
  }

  function appendToMemo(item) {
    const memoEditor = document.getElementById("memo-editor");
    if (!memoEditor) return;
    const separator = memoEditor.value && !memoEditor.value.endsWith("\n") ? "\n\n" : memoEditor.value ? "\n" : "";
    memoEditor.value += `${separator}${quoteExternal(item.text, item.createdAt)}`;
    memoEditor.dispatchEvent(new Event("input"));
    const previewTab = document.querySelector('.tab-btn[data-target="memo-preview-pane"].active');
    if (previewTab) previewTab.click();
  }

  function renderPairing(relay) {
    const urlInput = el("input", { type: "text", placeholder: "https://daily-notes-relay.<アカウント>.workers.dev", value: relay.relayUrl || "" });
    const codeInput = el("input", { type: "password", autocomplete: "off" });
    const button = el("button", { className: "primary", textContent: "中継サーバーとペアリング" });
    const result = el("div");
    button.addEventListener("click", async () => {
      button.disabled = true;
      result.replaceChildren();
      try {
        await api("/api/inbox/relay/pair", { relayUrl: urlInput.value, pairingCode: codeInput.value });
        await refresh();
      } catch (error) {
        result.replaceChildren(message(error.message, true));
        button.disabled = false;
      }
    });
    return el("section", { className: "inbox-relay" }, [
      message("私用デバイスとやり取りするため、中継サーバー（Cloudflare Workers）とペアリングします。業務PC用の鍵を作成し、公開鍵だけを中継サーバーに登録します。"),
      el("label", { textContent: "中継サーバーURL" }, [urlInput]),
      el("label", { textContent: "ペアリングコード" }, [codeInput]),
      el("div", { className: "inbox-actions" }, [button]),
      result,
    ]);
  }

  function renderFingerprints(relay) {
    return el("div", { className: "inbox-keys" }, [
      el("div", { textContent: `業務PCの鍵指紋: ${relay.myFingerprint}` }),
      el("div", { textContent: `私用デバイスの鍵指紋: ${relay.peerFingerprint || "（未取得：受信すると取得します）"}` }),
      message("初回は、私用デバイスの画面に表示される指紋と一致することを確認してください。"),
    ]);
  }

  function renderSendForm() {
    const text = el("textarea", { className: "inbox-send-text", placeholder: "私用デバイスへ送るメモ" });
    const files = el("input", { type: "file", multiple: true });
    const button = el("button", { textContent: "暗号化して私用デバイスへ送信" });
    const result = el("div");
    const readAsBase64 = (file) => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
      reader.onerror = () => reject(new Error(`${file.name} を読み込めませんでした。`));
      reader.readAsDataURL(file);
    });
    button.addEventListener("click", async () => {
      button.disabled = true;
      result.replaceChildren(message("送信中…"));
      try {
        const payload = { text: text.value, files: await Promise.all([...files.files].map(async (file) => ({ name: file.name, type: file.type, data: await readAsBase64(file) }))) };
        await api("/api/inbox/send", payload);
        text.value = "";
        files.value = "";
        result.replaceChildren(message(`送信しました（${new Date().toLocaleString("ja-JP")}）`));
      } catch (error) {
        result.replaceChildren(message(error.message, true));
      } finally {
        button.disabled = false;
      }
    });
    return el("details", { className: "inbox-send" }, [
      el("summary", { textContent: "私用デバイスへ送る" }),
      text,
      el("div", { className: "inbox-actions" }, [files]),
      el("div", { className: "inbox-actions" }, [button]),
      result,
    ]);
  }

  function renderItems(relay, items, notice) {
    const syncBtn = el("button", { className: "primary", textContent: "中継サーバーから受信" });
    const logoutBtn = el("button", { textContent: "ロック（ログアウト）" });
    const syncResult = el("div");

    syncBtn.addEventListener("click", async () => {
      syncBtn.disabled = true;
      syncResult.replaceChildren(message("受信中…"));
      try {
        const { received, failed } = await api("/api/inbox/sync", {});
        const text = `${received}件受信しました。` + (failed.length ? `\n受信できなかったもの（中継サーバーに残しています）:\n${failed.join("\n")}` : "");
        await refresh(message(text, failed.length > 0));
      } catch (error) {
        syncResult.replaceChildren(message(error.message, true));
        syncBtn.disabled = false;
      }
    });

    logoutBtn.addEventListener("click", async () => {
      await api("/api/inbox/logout", {}).catch(() => {});
      await refresh();
    });

    const list = items.length
      ? items.map((item) => {
        const text = el("pre", { className: "inbox-item-text", textContent: item.text || "（本文なし）" });
        const files = el("ul", { className: "inbox-item-files" }, item.files.map((file) => el("li", {}, [
          el("a", { href: `/api/inbox/items/${encodeURIComponent(item.id)}/files/${file.index}`, textContent: `📎 ${file.name}`, download: file.name }),
          ` (${formatSize(file.size)})`,
        ])));
        const appendBtn = el("button", { textContent: "メモに追記", disabled: !item.text });
        const deleteBtn = el("button", { className: "danger", textContent: "削除" });
        appendBtn.addEventListener("click", () => {
          appendToMemo(item);
          appendBtn.textContent = "✓ 追記しました";
        });
        deleteBtn.addEventListener("click", async () => {
          if (!confirm("この受信アイテムを削除しますか？")) return;
          try {
            await api(`/api/inbox/items/${encodeURIComponent(item.id)}/delete`, {});
            await refresh();
          } catch (error) {
            alert(error.message);
          }
        });
        return el("article", { className: "inbox-item" }, [
          el("div", { className: "inbox-item-date", textContent: `送信 ${new Date(item.createdAt).toLocaleString("ja-JP")}` }),
          text,
          item.files.length ? files : "",
          el("div", { className: "inbox-actions" }, [appendBtn, deleteBtn]),
        ]);
      })
      : [message("受信アイテムはありません。")];

    body.replaceChildren(
      notice || "",
      el("div", { className: "inbox-actions" }, [syncBtn, logoutBtn]),
      syncResult,
      renderFingerprints(relay),
      renderSendForm(),
      el("div", { className: "inbox-list" }, list),
      message("※ 私用デバイスから持ち込まれた内容です。添付ファイルは開く前にウイルススキャン等で確認してください。"),
    );
  }

  async function refresh(notice) {
    body.replaceChildren(message("読み込み中…"));
    let status;
    try {
      status = await api("/api/inbox/status");
    } catch (error) {
      body.replaceChildren(message(error.message, true));
      return;
    }
    if (!status.hostOk) {
      body.replaceChildren(message(`デバイス認証のため ${status.expectedOrigin} で開き直してください。`, true));
      return;
    }
    if (!window.PublicKeyCredential) {
      body.replaceChildren(message("このブラウザはデバイス認証（WebAuthn）に対応していません。", true));
      return;
    }
    if (!status.registered) return renderRegister(status);
    if (!status.authenticated) return renderLogin(status);
    try {
      const relay = await api("/api/inbox/relay");
      if (!relay.paired) {
        const logoutBtn = el("button", { textContent: "ロック（ログアウト）" });
        logoutBtn.addEventListener("click", async () => { await api("/api/inbox/logout", {}).catch(() => {}); await refresh(); });
        body.replaceChildren(renderPairing(relay), el("div", { className: "inbox-actions" }, [logoutBtn]));
        return;
      }
      const { items } = await api("/api/inbox/items");
      renderItems(relay, items, notice);
    } catch (error) {
      if (error.status === 401) return renderLogin({ ...status, authenticated: false });
      body.replaceChildren(message(error.message, true));
    }
  }

  openBtn.addEventListener("click", () => {
    overlay.classList.add("open");
    refresh();
  });
  closeBtn.addEventListener("click", () => overlay.classList.remove("open"));
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) overlay.classList.remove("open");
  });
  overlay.addEventListener("keydown", (event) => {
    if (event.key === "Escape") overlay.classList.remove("open");
  });
})();
