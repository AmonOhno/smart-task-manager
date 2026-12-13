#!/usr/bin/env node
// 中継サーバーのデプロイ自動化: node deploy.mjs [--dry-run | --ci]
//  ・通常は GitHub Actions（.github/workflows/relay.yml）が --ci で実行する
//  ・私用PCから手動でデプロイすることもできる（引数なし）
//
//  1. テスト（worker.test.mjs）を実行し、失敗したら中止
//  2. Cloudflare にログインしていなければ `wrangler login`
//  3. KV namespace の id を決める（環境変数 RELAY_KV_ID → .kv-namespace-id → wrangler.toml → 既存の namespace → 新規作成）
//  4. id を差し込んだ wrangler.deploy.toml を生成してデプロイ（追跡対象の wrangler.toml は書き換えない）
//  5. PAIRING_CODE が未登録なら、ランダムに生成して登録し、この端末の画面にだけ一度表示する
//
// --dry-run: 1 と、Cloudflare に接続しない `wrangler deploy --dry-run` だけを行う
// --ci:      GitHub Actions 用。環境変数 CLOUDFLARE_API_TOKEN と RELAY_KV_ID が必須。
//            ログイン・KV の作成・PAIRING_CODE の生成は行わない（コードをログに出さないため）
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const BASE_CONFIG = join(DIR, "wrangler.toml");
const DEPLOY_CONFIG = join(DIR, "wrangler.deploy.toml");
const ID_FILE = join(DIR, ".kv-namespace-id");
const PLACEHOLDER = "REPLACE_WITH_KV_NAMESPACE_ID";
const WRANGLER = ["--yes", "wrangler@4"];
const dryRun = process.argv.includes("--dry-run");
const ci = process.argv.includes("--ci");

function step(message) {
  console.log(`\n▶ ${message}`);
}

function fail(message) {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

function run(command, args, { capture = false, input } = {}) {
  const result = spawnSync(command, args, {
    cwd: DIR,
    encoding: "utf8",
    input,
    shell: process.platform === "win32",
    stdio: capture || input !== undefined ? ["pipe", "pipe", "pipe"] : "inherit",
  });
  if (result.error) fail(`${command} を実行できません: ${result.error.message}`);
  return result;
}

const wrangler = (args, options) => run("npx", [...WRANGLER, ...args], options);

// wrangler の出力には警告が混ざることがあるので、最初の JSON 配列だけを取り出す
function parseJsonArray(text) {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end < start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

const isKvId = (value) => /^[0-9a-f]{32}$/i.test(String(value || "").trim());

function idFromBaseConfig() {
  const match = readFileSync(BASE_CONFIG, "utf8").match(/^id\s*=\s*"([^"]*)"/m);
  return match && match[1] !== PLACEHOLDER ? match[1] : null;
}

function findNamespace() {
  const result = wrangler(["kv", "namespace", "list"], { capture: true });
  if (result.status !== 0) fail(`KV namespace の一覧を取得できません。\n${result.stderr}`);
  const list = parseJsonArray(result.stdout) || [];
  const matches = list.filter((ns) => ns.title === "RELAY" || /(^|-)RELAY$/.test(ns.title || ""));
  if (matches.length > 1) {
    fail(`RELAY 用の KV namespace が複数あります（${matches.map((ns) => `${ns.title}: ${ns.id}`).join(", ")}）。\n使う id を RELAY_KV_ID=<id> node deploy.mjs のように指定してください。`);
  }
  return matches[0]?.id || null;
}

function resolveKvId() {
  const candidates = [
    ["環境変数 RELAY_KV_ID", process.env.RELAY_KV_ID],
    [".kv-namespace-id", existsSync(ID_FILE) ? readFileSync(ID_FILE, "utf8").trim() : null],
    ["wrangler.toml", idFromBaseConfig()],
  ];
  for (const [source, value] of candidates) {
    if (!value) continue;
    if (!isKvId(value)) fail(`${source} の KV namespace id が不正です: ${value}`);
    console.log(`  ${source} の id を使います`);
    return value.trim();
  }
  let id = findNamespace();
  if (id) {
    console.log("  Cloudflare 上の既存の KV namespace を使います");
    return id;
  }
  console.log("  KV namespace がないため作成します");
  if (wrangler(["kv", "namespace", "create", "RELAY"]).status !== 0) fail("KV namespace を作成できませんでした。");
  id = findNamespace();
  if (!id) fail("作成した KV namespace が見つかりません。RELAY_KV_ID=<id> node deploy.mjs で指定してください。");
  return id;
}

function writeDeployConfig(id) {
  const base = readFileSync(BASE_CONFIG, "utf8");
  if (!/^id\s*=\s*"[^"]*"/m.test(base)) fail("wrangler.toml に KV namespace の id 行が見つかりません。");
  const generated = base.replace(/^id\s*=\s*"[^"]*"/m, `id = "${id}"`);
  writeFileSync(DEPLOY_CONFIG, `# deploy.mjs が生成（git 管理外）。編集は wrangler.toml に行うこと\n${generated}`);
}

function resolveDryRunId() {
  const fromFile = existsSync(ID_FILE) ? readFileSync(ID_FILE, "utf8").trim() : null;
  const id = [process.env.RELAY_KV_ID, fromFile, idFromBaseConfig()].find(isKvId);
  return id || "0".repeat(32);
}

// 1. テスト
step("テストを実行");
if (run(process.execPath, ["--test", "worker.test.mjs"]).status !== 0) fail("テストが失敗したためデプロイを中止しました。");

if (dryRun) {
  step("ドライラン（Cloudflare には接続しません）");
  writeDeployConfig(resolveDryRunId());
  if (wrangler(["deploy", "--dry-run", "--config", DEPLOY_CONFIG]).status !== 0) fail("ドライランが失敗しました。");
  console.log("\n✔ ドライラン完了");
  process.exit(0);
}

// 2. ログイン（CI では API トークンを使う）
step("Cloudflare のログインを確認");
if (ci) {
  if (!process.env.CLOUDFLARE_API_TOKEN) fail("CLOUDFLARE_API_TOKEN が設定されていません（GitHub の Secrets に登録してください）。");
  if (!isKvId(process.env.RELAY_KV_ID)) fail("RELAY_KV_ID が設定されていないか不正です（GitHub の Variables に KV namespace の id を登録してください）。");
  console.log("  CLOUDFLARE_API_TOKEN を使います");
} else {
  const whoami = wrangler(["whoami"], { capture: true });
  if (whoami.status !== 0 || /not authenticated|You are not logged in/i.test(whoami.stdout + whoami.stderr)) {
    if (wrangler(["login"]).status !== 0) fail("Cloudflare にログインできませんでした。");
  }
}

// 3. KV namespace
step("KV namespace を確認");
const kvId = ci ? process.env.RELAY_KV_ID.trim() : resolveKvId();
if (!ci) writeFileSync(ID_FILE, `${kvId}\n`);

// 4. デプロイ
step("デプロイ");
writeDeployConfig(kvId);
if (wrangler(["deploy", "--config", DEPLOY_CONFIG]).status !== 0) fail("デプロイに失敗しました。");

// 5. ペアリングコード
step("ペアリングコード（PAIRING_CODE）を確認");
const secrets = wrangler(["secret", "list", "--format", "json", "--config", DEPLOY_CONFIG], { capture: true });
const secretList = secrets.status === 0 ? parseJsonArray(secrets.stdout) : null;
const names = (secretList || []).map((secret) => secret.name);
if (!secretList) {
  console.warn("  シークレット一覧を取得できませんでした。未登録なら `npx wrangler secret put PAIRING_CODE --config wrangler.deploy.toml` で登録してください。");
} else if (names.includes("PAIRING_CODE")) {
  console.log("  登録済みです（値は表示しません）");
} else if (ci) {
  fail("PAIRING_CODE が未登録です。私用PCで `npx wrangler secret put PAIRING_CODE --name daily-notes-relay` を実行して登録してください。");
} else {
  const code = randomBytes(18).toString("base64url");
  const put = wrangler(["secret", "put", "PAIRING_CODE", "--config", DEPLOY_CONFIG], { input: `${code}\n` });
  if (put.status !== 0) fail(`PAIRING_CODE を登録できませんでした。\n${put.stderr}`);
  console.log("\n  ペアリングコードを登録しました。業務PCと私用デバイスのペアリングで一度ずつ入力します。");
  console.log("  この画面以外（チャット・メールなど）には貼り付けないでください。");
  console.log(`\n      ${code}\n`);
}

console.log("\n✔ 完了。上に表示された https://daily-notes-relay.<アカウント>.workers.dev が中継サーバーです。");
console.log("   業務PC: <URL>/work.html   私用デバイス: <URL>/");
