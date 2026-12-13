const crypto = require("crypto");
const path = require("path");
const { execFile } = require("child_process");

function parseMeetings(date, text, now = new Date()) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof text !== "string") throw new Error("日付とMTG本文を指定してください。");
  const day = new Date(`${date}T00:00:00`);
  if (Number.isNaN(day.getTime()) || `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}` !== date) throw new Error("日付が不正です。");
  const meetings = new Map();
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    const fail = (message) => { throw new Error(`${index + 1}行目: ${message}`); };
    const match = line.match(/^\s*-\s+(\d{1,2}):(\d{2})\s+(.+?)\s+\[Meet\]\((https?:\/\/\S+)\)\s*$/i);
    if (!match) fail("- 10:00 タイトル [Meet](URL) の形式で入力してください。");
    const [, hour, minute, title, rawUrl] = match;
    if (+hour > 23 || +minute > 59) fail("開始時刻が不正です。");
    if (!title.trim() || /[\x00-\x1f\x7f]/.test(title) || title.length > 1000) fail("タイトルが不正です。");
    let url;
    try { url = new URL(rawUrl); } catch { fail("URLが不正です。"); }
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || /["'<>\x00-\x1f\x7f]/.test(rawUrl) || url.href.length > 4000) fail("URLが不正です。");
    const start = `${date}T${hour.padStart(2, "0")}:${minute}:00`;
    const startDate = new Date(start);
    if (startDate.getHours() !== +hour || startDate.getMinutes() !== +minute) fail("開始日時が不正です。");
    if (startDate <= now) return;
    const id = crypto.createHash("sha256").update(`${start}\n${url.href}`).digest("hex");
    const existing = meetings.get(id);
    if (existing && existing.title !== title) fail("同じ開始日時・URLに異なるタイトルがあります。");
    const launch = `Start-Process -FilePath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(url.href).toString("base64")}')))`;
    meetings.set(id, { id, title, start, url: url.href, arguments: `-NoProfile -NonInteractive -EncodedCommand ${Buffer.from(launch, "utf16le").toString("base64")}` });
  });
  if (!text.trim()) throw new Error("MTGを1件以上入力してください。");
  return [...meetings.values()];
}

function runScheduler(meetings, execute = execFile) {
  return new Promise((resolve, reject) => {
    const child = execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "schedule-meetings.ps1")], { windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new Error("Windowsタスク スケジューラへの接続に失敗しました。実行権限とPowerShellの設定を確認してください。"));
      try { resolve(JSON.parse(stdout.replace(/^\uFEFF/, "").trim())); } catch { reject(new Error("スケジューラの応答が不正です。")); }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ meetings, cleanupOnly: !meetings.length }));
  });
}

function createQueue(run = runScheduler) {
  let pending = Promise.resolve();
  return (meetings) => {
    const result = pending.then(() => run(meetings));
    pending = result.catch(() => {});
    return result;
  };
}

module.exports = { parseMeetings, runScheduler, createQueue };
