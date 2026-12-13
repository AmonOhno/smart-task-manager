# Daily Notes 受信箱（Cloudflare Workers）

業務PCを開かない日（土日など、業務PCは電源オフ/スリープ）に、私用デバイスから業務PCへメモ・ファイルを送るための仕組み。
すべて Cloudflare Workers から配信されるブラウザ版で、**業務PCにソースや Node.js を置く必要はない**。

| ページ | URL | 使う端末 | できること |
|--------|-----|----------|------------|
| 送信ページ | `https://<中継サーバー>/` | 私用デバイス | メモ・ファイルを暗号化して送信（送信のみ） |
| 受信ページ | `https://<中継サーバー>/work.html` | 業務PC（Edge / Chrome） | 「メモを受信」→ Windows Hello 認証 → 復号 → 本文を表示・コピー／添付をダウンロード（受信のみ） |

既存のタスク管理アプリ（`../app/`）とは独立しており、`../app/` には手を入れていない。

## 構成

```
私用デバイス（ブラウザ）           Cloudflare Workers + KV            業務PC（ブラウザ）
 index.html / personal.js ──暗号文──▶ src/worker.mjs ──暗号文──▶ work.html / work.js ──▶ 画面表示・ダウンロード
 鍵: IndexedDB（取り出し不可）     公開鍵・暗号文・WebAuthn公開鍵のみ   鍵: IndexedDB（取り出し不可）
```

- 方向は **私用デバイス → 業務PC の一方向のみ**（業務PCからは送信できない。私用デバイスからは受信できない）
- やり取りできるのは **ペアリング済みの2台（`personal` / `work`）のみ**

## セキュリティ

| 対策 | 内容 |
|------|------|
| エンドツーエンド暗号 | 送信ごとの一時 ECDH(P-256) 鍵 × 業務PCの暗号鍵 → HKDF-SHA256 → AES-256-GCM（`public/e2e-crypto.js`）。中継サーバーは内容を読めない |
| 送信元の真正性 | 私用デバイスの署名鍵（ECDSA P-256）でヘッダー＋暗号文に署名。業務PCは署名検証に成功したものだけ復号・表示 |
| 鍵の保管 | 両端末とも秘密鍵は WebCrypto の「取り出し不可」鍵として IndexedDB に保存（JavaScript からも中身を取り出せない） |
| 中継サーバーの利用制限 | 全 API リクエストをデバイスの署名鍵で署名（時刻 ±5 分、変更系はナンス再利用不可）。未登録の鍵・第三者は 401 |
| 業務PCでの受信認証 | 受信（一覧・取得・削除）には、デバイス署名に加えて **Windows Hello（WebAuthn、生体認証/PIN 必須）で得た10分間のセッション** が必要。中継サーバー側で検証するため、ブラウザの鍵を盗まれただけでは受信できない |
| ペアリング | Worker シークレット `PAIRING_CODE`（16文字以上）を知っている場合のみ、各デバイス枠に1回だけ登録可能。業務PCは Windows Hello の登録が必須。10回失敗で1時間ロック |
| 鍵のすり替え検知 | 相手の公開鍵は初回取得時に固定し、変わっていたら停止。両端末の画面に鍵指紋を表示し、目視で照合する |
| 表示・ダウンロード時の安全性 | 本文はテキストとして表示（HTML として描画しない）。添付は常に `application/octet-stream` としてダウンロードさせ（ブラウザ内で開かない）、ファイル名からパス・Windows 予約文字/予約名を除去 |
| 中継上の保持期間 | 業務PCの受信画面で「削除」を押したものを中継サーバーから削除（Windows Hello 認証後10分以内）。削除しなかったものも 30 日で自動削除 |
| 配信元 | 送受信ページのコードは Cloudflare から配信される。**Cloudflare アカウントには必ず2段階認証を設定する**（乗っ取られるとページを差し替えられるため） |

上限: 1件あたり添付 10 件・合計 5MB（送信ページで制限）・暗号文 12MB、業務PCの受信待ちは 100 件まで。

## 受信画面（業務PC）

- 受信したメモを新しい順に表示する。本文は「本文をコピー」でクリップボードへコピーできる
- 添付ファイルはリンクをクリックすると、ブラウザの通常のダウンロード（既定ではダウンロードフォルダ）に保存される
- 受信しただけでは中継サーバーから消えない。コピー・ダウンロードが済んだら「削除」を押す（タブを閉じても、再度「メモを受信」で同じメモを表示できる）
- 復号した内容はページのメモリ上にだけ置き、ブラウザのストレージには保存しない

## 自動デプロイ（GitHub Actions）

`.github/workflows/relay.yml` が、`my-task/relay` の変更を検知して動く。

| きっかけ | 内容 |
| --- | --- |
| PR の作成・更新 | テスト + Cloudflare に接続しない構成チェック（`node deploy.mjs --dry-run`） |
| main へのマージ（push） | 上記に加えて Cloudflare Workers へ本番デプロイ（`node deploy.mjs --ci`） |
| Actions タブの「Run workflow」 | 手動で本番デプロイ |

### 初回の設定（GitHub の Settings → Secrets and variables → Actions）

| 種類 | 名前 | 値 |
| --- | --- | --- |
| Secret | `CLOUDFLARE_API_TOKEN` | Cloudflare ダッシュボード → My Profile → API Tokens →「Edit Cloudflare Workers」テンプレートで作成したトークン |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare ダッシュボードの Workers & Pages 画面右側にある Account ID |
| Variable | `RELAY_KV_ID` | KV namespace の id（`npx wrangler kv namespace list` の `RELAY` の id。手元の `wrangler.toml` や `.kv-namespace-id` に書いたものと同じ） |

- `PAIRING_CODE` は Cloudflare 側のシークレットで、Actions は読み書きしない（ログに出ないようにするため）。未登録のときはデプロイ後にエラーで知らせるので、私用PCで `npx wrangler secret put PAIRING_CODE --name daily-notes-relay` を実行する
- KV namespace の作成も Actions では行わない。初回は下の手動デプロイを一度実行するか、`npx wrangler kv namespace create RELAY` で作成する

## 手動デプロイ（私用PCで実施）

```bash
cd my-task/relay
node deploy.mjs            # Node.js 18 以上。wrangler は npx が自動で取得する
```

`deploy.mjs` は次を自動で行う。

1. テスト（`worker.test.mjs`）を実行し、失敗したら中止
2. Cloudflare にログインしていなければ `wrangler login`（ブラウザが開く）
3. KV namespace の id を決める。優先順は次のとおりで、決まった id は `.kv-namespace-id`（git 管理外）に保存し、次回から使う
   1. 環境変数 `RELAY_KV_ID`
   2. `.kv-namespace-id`
   3. `wrangler.toml` に直接書いた id
   4. Cloudflare 上の既存の `RELAY` namespace
   5. どれもなければ新規作成
4. id を差し込んだ `wrangler.deploy.toml`（git 管理外）を生成してデプロイ。追跡対象の `wrangler.toml` は書き換えないので、`git pull` と衝突しない
5. `PAIRING_CODE` が未登録なら、ランダムなコードを生成して登録し、ターミナルに一度だけ表示する。登録済みなら変更しない

`node deploy.mjs --dry-run` を使うと、テストと Cloudflare に接続しない構成チェックだけを行う。

以前 `wrangler.toml` に KV の id を直接書いた場合も、そのまま動く。`git checkout wrangler.toml` で元に戻したい場合は、先に一度 `node deploy.mjs` を実行して `.kv-namespace-id` を作っておく。

- 独自ドメインに変える場合は、Windows Hello の登録がドメインに紐づくため、業務PCのペアリングをやり直す
- デバイスを登録し直す場合は KV から削除する: `npx wrangler kv key delete --binding RELAY --config wrangler.deploy.toml device:work`（または `device:personal`）。あわせて各端末のサイトデータ（IndexedDB）を削除する

## 初回セットアップ

1. 業務PCの Edge / Chrome で `https://<中継サーバー>/work.html` を開き、`PAIRING_CODE` を入力 →「ペアリング」→ Windows Hello で登録
2. 私用デバイスで `https://<中継サーバー>/` を開き、`PAIRING_CODE` を入力 →「ペアリング」
3. 両方の画面の鍵指紋（業務PCの「設定・確認」と私用デバイスの上部）が一致していることを確認

## 使い方

- 私用デバイス: 送信ページでメモ・ファイルを入力して「暗号化して送信」
  - 「🎤 音声入力」で話した内容をメモに書き足せる（Chrome / Edge / Safari。対応していないブラウザではボタンを表示しない）
  - 音声認識では、音声がブラウザ提供元（Google / Apple など）のサーバーで文字に変換される。この部分は暗号化の対象外なので、機密性の高い内容は手入力にする
- 業務PC: 受信ページで「メモを受信」→ Windows Hello → 本文をコピー／添付をダウンロード →「削除」

## 注意

- 業務PCのブラウザのグループポリシーで、`*.workers.dev` へのアクセスやファイルのダウンロードが禁止されている場合は利用できない
- 添付ファイルのウイルス検査は行わない。開く前に確認すること

## 開発

- テスト: `node --test relay/worker.test.mjs`（Worker をインメモリ KV でインプロセス実行。Cloudflare には接続しない）
- `public/` はそのまま静的配信される（`_headers` で CSP 等を設定）
