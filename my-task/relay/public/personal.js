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

  // --- 音声入力（Web Speech API）。確定した文字だけをカーソル位置に挿入する ---
  // 注意: Chrome / Safari の音声認識は、音声をブラウザ提供元（Google / Apple）のサーバーで文字にする（暗号化前）
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;

  function insertAtCursor(textarea, value) {
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? start;
    textarea.setRangeText(value, start, end, "end");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function stopVoice() {
    if (recognition) recognition.stop();
  }

  function startVoice() {
    recognition = new Recognition();
    recognition.lang = "ja-JP";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) insertAtCursor($("text"), result[0].transcript);
        else interim += result[0].transcript;
      }
      $("voice-preview").textContent = interim;
      $("voice-preview").hidden = !interim;
    };
    recognition.onerror = (event) => {
      if (event.error === "no-speech" || event.error === "aborted") return;
      const messages = {
        "not-allowed": "マイクの使用が許可されていません。ブラウザの設定でこのサイトのマイクを許可してください。",
        "service-not-allowed": "このブラウザでは音声認識が使えません。キーボードの音声入力（マイクボタン）をご利用ください。",
        "audio-capture": "マイクが見つかりません。",
        network: "音声認識サービスに接続できません。",
      };
      setStatus(messages[event.error] || `音声入力エラー: ${event.error}`, "error");
    };
    recognition.onend = () => {
      recognition = null;
      $("voice-button").setAttribute("aria-pressed", "false");
      $("voice-button").textContent = "🎤 音声入力";
      $("voice-preview").hidden = true;
      if ($("status").textContent.startsWith("話してください")) setStatus("");
    };
    recognition.start();
    $("voice-button").setAttribute("aria-pressed", "true");
    $("voice-button").textContent = "■ 停止";
    $("text").focus();
    setStatus("話してください。終わったら「停止」を押します。");
  }

  if (Recognition) {
    $("voice-button").hidden = false;
    $("voice-button").addEventListener("click", () => {
      if (recognition) return stopVoice();
      try {
        startVoice();
      } catch (error) {
        recognition = null;
        setStatus(`音声入力を開始できません: ${error.message}`, "error");
      }
    });
  }

  $("send-button").addEventListener("click", async () => {
    stopVoice();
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
