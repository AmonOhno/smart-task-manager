// 受信したメモ・添付をローカルフォルダへ保存するときの名前付け・本文生成（ブラウザ / Node 共通）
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

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  // 例: 2026-12-13_093015_1a2b3c4d
  function folderName(createdAt, id) {
    const d = new Date(createdAt);
    const stamp = Number.isNaN(d.getTime()) ? "unknown-date" : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return `${stamp}_${String(id).replace(/[^0-9a-f]/gi, "").slice(-8) || "item"}`;
  }

  // 添付ファイル名を決める（memo.md と衝突しない・重複しない）
  function attachmentNames(names) {
    const used = new Set(["memo.md"]);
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

  function memoMarkdown({ text, createdAt, receivedAt, attachments }) {
    const format = (value) => new Date(value).toLocaleString("ja-JP");
    const lines = [
      "# 私用デバイスからのメモ",
      "",
      `- 送信日時: ${format(createdAt)}`,
      `- 受信日時: ${format(receivedAt)}`,
    ];
    if (attachments.length) lines.push(`- 添付: ${attachments.join(", ")}`);
    lines.push("", text || "（本文なし）", "");
    return lines.join("\n");
  }

  const api = { sanitizeFileName, folderName, attachmentNames, memoMarkdown };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.InboxFiles = api;
})(globalThis);
