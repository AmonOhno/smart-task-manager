// 受信した添付ファイルをダウンロードするときの名前付け（ブラウザ / Node 共通）
((root) => {
  "use strict";
  const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

  // Windows で安全なファイル名にする（パス区切り・予約文字・予約名・末尾のドット/空白を除去）
  function sanitizeFileName(name) {
    let base = String(name || "").split(/[\\/]/).pop()
      .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
      .replace(/^[.\s]+|[.\s]+$/g, "")
      .slice(0, 120);
    if (!base) base = "attachment";
    if (RESERVED.test(base)) base = `_${base}`;
    return base;
  }

  // 添付ファイル名を決める（同じメモ内で重複しない）
  function attachmentNames(names) {
    const used = new Set();
    return names.map((raw) => {
      const safe = sanitizeFileName(raw);
      const dot = safe.lastIndexOf(".");
      const stem = dot > 0 ? safe.slice(0, dot) : safe;
      const ext = dot > 0 ? safe.slice(dot) : "";
      let candidate = safe;
      for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = `${stem} (${i})${ext}`;
      used.add(candidate.toLowerCase());
      return candidate;
    });
  }

  const api = { sanitizeFileName, attachmentNames };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.InboxFiles = api;
})(globalThis);
