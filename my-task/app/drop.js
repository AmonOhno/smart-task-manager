(() => {
  "use strict";
  const STORAGE_KEY = "dn_inbox_drop_token";
  const MAX_FILES = 10;
  const MAX_BYTES = 10 * 1024 * 1024;
  const form = document.getElementById("drop-form");
  const tokenInput = document.getElementById("token");
  const remember = document.getElementById("remember");
  const textInput = document.getElementById("text");
  const filesInput = document.getElementById("files");
  const submit = document.getElementById("submit");
  const status = document.getElementById("status");

  // URL の #以降にトークンを付けたブックマークにも対応（# 以降はサーバーへ送信されない）
  const hashToken = new URLSearchParams(location.hash.slice(1)).get("t");
  if (hashToken) {
    tokenInput.value = hashToken;
    history.replaceState(null, "", location.pathname);
  } else {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) { tokenInput.value = saved; remember.checked = true; }
  }

  function setStatus(message, kind) {
    status.textContent = message;
    status.className = kind || "";
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
      reader.onerror = () => reject(new Error(`${file.name} を読み込めませんでした。`));
      reader.readAsDataURL(file);
    });
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const files = [...filesInput.files];
    if (files.length > MAX_FILES) return setStatus(`添付は${MAX_FILES}件までです。`, "error");
    if (files.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES) return setStatus("添付ファイルの合計が10MBを超えています。", "error");
    if (!textInput.value.trim() && !files.length) return setStatus("メモか添付ファイルを入力してください。", "error");

    submit.disabled = true;
    setStatus("送信中…");
    try {
      const payload = {
        token: tokenInput.value.trim(),
        text: textInput.value,
        files: await Promise.all(files.map(async (file) => ({ name: file.name, type: file.type, data: await readAsBase64(file) }))),
      };
      const response = await fetch("/api/inbox/drop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `送信に失敗しました (${response.status})`);
      if (remember.checked) localStorage.setItem(STORAGE_KEY, payload.token);
      else localStorage.removeItem(STORAGE_KEY);
      textInput.value = "";
      filesInput.value = "";
      setStatus(`送信しました（${new Date().toLocaleString("ja-JP")}）`, "ok");
    } catch (error) {
      setStatus(error.message, "error");
    } finally {
      submit.disabled = false;
    }
  });
})();
