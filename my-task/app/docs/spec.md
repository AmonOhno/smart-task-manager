# Daily Notes アプリ 仕様書

## 概要

タスク管理と日次メモを一画面で行えるローカルWebアプリケーション。  
記載自由度の高いフリーフォーマットで、日付ごとにノートを管理する。

---

## 動作環境

| 項目 | 内容 |
|------|------|
| ランタイム | Node.js (v18以上推奨) |
| ブラウザ | モダンブラウザ (Chrome/Edge推奨) |
| OS | Windows |
| ポート | 49849（`127.0.0.1` のみで待ち受け） |
| URL | http://localhost:49849 |

---

## 起動方法

### 事前準備

`my-task` と同じ親ディレクトリに `my-task-data` リポジトリをクローンし、`my-task/data/` として配置する。

```powershell
git clone https://github.com/ohno-a_worksap/my-task.git
git clone https://github.com/ohno-a_worksap/my-task-data.git my-task/data
cd my-task
```

### サーバー起動

```powershell
node app/server.js
```
---

## 画面構成

2カラムレイアウト（左1/3 : 右2/3）

### 左パネル: タスク一覧
- 現在のタスクを管理するフリーフォーマット入力欄
- `data/task.md` ファイルと同期（自動保存）
- Edit / Preview タブ切替（デフォルト: Preview）

### 右パネル: Daily Notes
- 日付ごとに1つのテキストエリア
- `data/notes/YYYY-MM-DD.md` ファイルとして保存
- Edit / Preview タブ切替（デフォルト: Preview）
- 日付ナビゲーション（◀ ▶ / カレンダー / 今日ボタン）
- タイムライン: 全日付のノートを新しい順に一覧表示、トグルで開閉可能

---

## テキスト描画

- Markdown形式（marked.js によるGFMレンダリング）
- `<details>/<summary>` タグによる折りたたみ表示に対応
- 全リンクは新規タブで開く (`target="_blank"`)
- `project://` リンクはWindowsエクスプローラーでフォルダを開く

---

## ショートカット機能

| トリガー | 場所 | 動作 |
|----------|------|------|
| `/` | タスクエディタ | プロジェクト選択メニュー表示。`_tasks`フォルダのプロジェクト一覧から選択→リンク挿入 |
| `[` | 全エディタ | リンク挿入ダイアログ表示。表示テキスト・URLを入力して`[text](url)`挿入 |
| `<` | 全エディタ | スニペットメニュー表示。下記の表現を選択して挿入 |
| `Enter` (リスト行) | 全エディタ | `* ` / `- ` / `+ ` 行の次行に同記号を自動継続 |

### `<` スニペットメニューの選択肢

| 選択肢 | 挿入内容 |
|--------|----------|
| Toggle (折りたたみ) | `<details><summary>...</summary>...</details>` |
| 箇条書き (リスト) | `* ` × 3行 |
| チェックリスト | `- [ ] ` × 3行 |
| 表 (テーブル) | 3列のMarkdownテーブルテンプレート |
| 区切り線 | `---` |
| コードブロック | ` ``` ``` ` |
| 引用 | `> ` |

### Preview画面のコピー機能

- Preview右上に「📋 Copy MD」ボタンを表示（ホバーで出現）
- クリックでMarkdownソースコードをそのままクリップボードにコピー

---

## データ保存

| データ | 保存先 | 形式 |
|--------|--------|------|
| タスク一覧 | `data/task.md` | Markdownテキスト |
| メモ | `data/memo.md` | Markdownテキスト |
| 日次ノート | `data/notes/YYYY-MM-DD.md` | Markdownテキスト (日付ごとに1ファイル) |

- `data/` は別リポジトリ `my-task-data` として管理
- 入力停止0.5秒後に自動保存
- 保存時刻を画面右下に表示

---

## サーバーAPI

| メソッド | パス | 機能 |
|----------|------|------|
| GET | `/api/tasks` | task.md 読込 |
| POST | `/api/tasks` | task.md 書込 |
| GET | `/api/notes` | 全日付のノートを一括取得 |
| GET | `/api/notes/:date` | 指定日付のノート取得 |
| POST | `/api/notes/:date` | 指定日付のノート保存/削除 |
| GET | `/api/projects` | `_tasks`フォルダのプロジェクト一覧取得 |
| GET | `/api/projects/:name` | プロジェクト内ファイル一覧取得 |
| POST | `/api/open-folder` | 指定フォルダをエクスプローラーで開く |
| GET | `/api/inbox/status` | 受信箱のデバイス登録・認証状態 |
| POST | `/api/inbox/register/options`, `/api/inbox/register/verify` | WebAuthn デバイス登録（登録コード必須） |
| POST | `/api/inbox/login/options`, `/api/inbox/login/verify` | WebAuthn デバイス認証 |
| POST | `/api/inbox/logout` | 受信箱セッションの失効 |
| GET | `/api/inbox/relay` | 中継サーバーとのペアリング状態・鍵指紋（要デバイス認証） |
| POST | `/api/inbox/relay/pair` | 中継サーバーとのペアリング（要デバイス認証） |
| POST | `/api/inbox/sync` | 中継サーバーから受信・復号してローカルに保存（要デバイス認証） |
| POST | `/api/inbox/send` | 私用デバイスへ暗号化して送信（要デバイス認証） |
| GET | `/api/inbox/items` | 受信アイテム一覧（要デバイス認証） |
| GET | `/api/inbox/items/:id/files/:index` | 添付ファイルのダウンロード（要デバイス認証） |
| POST | `/api/inbox/items/:id/delete` | 受信アイテム削除（要デバイス認証） |

---

## ファイル構成

### リポジトリ構成

- `my-task` (`ohno-a_worksap/my-task`): アプリ基盤（HTML/CSS/JS/サーバー）
- `my-task-data` (`ohno-a_worksap/my-task-data`): ユーザーデータ（`task.md`, `memo.md`, `notes/`）

### 配置例

```
my-task/                    # ohno-a_worksap/my-task
├── .git/
├── .gitignore              # /data を無視
├── app/
│   ├── index.html          # メインHTML
│   ├── style.css           # スタイルシート
│   ├── app.js              # フロントエンドロジック
│   ├── server.js           # Node.jsサーバー (ポート49849)
│   ├── inbox-server.js     # 受信箱 API（デバイス認証・中継サーバーとの送受信）
│   ├── webauthn.js         # WebAuthn 検証（依存なし）
│   ├── inbox-ui.js         # 受信箱ダイアログ（業務PC側）
├── relay/                  # 中継サーバー（Cloudflare Workers）
│   ├── wrangler.toml
│   ├── src/worker.mjs      # 中継 API（署名検証・暗号文の保管）
│   └── public/             # 私用デバイス用ページ・共通暗号モジュール (e2e-crypto.js)
├── inbox/                  # 受信箱の受信済みデータ・鍵（.gitignore 済み）
│   └── docs/
│       └── spec.md         # 本仕様書
└── data/                   # ohno-a_worksap/my-task-data（ネストされたリポジトリ）
    ├── .git/
    ├── task.md             # タスク一覧データ
    ├── memo.md             # メモデータ
    └── notes/              # 日次ノート保存フォルダ
        └── YYYY-MM-DD.md
```

---

## 受信箱（添付エリア）

業務PCを開かない日（土日など、業務PCは電源オフ/スリープ）に、私用デバイスと業務PCの間でメモ・ファイルをやり取りする機能。

### 構成

```
私用デバイス（ブラウザ）            Cloudflare Workers（中継）            業務PC
 relay/public/index.html  ──暗号文──▶  relay/src/worker.mjs  ◀──暗号文──  app/server.js (localhost のみ)
 鍵: IndexedDB（取り出し不可）          KV: 公開鍵と暗号文のみ             鍵: inbox/keys.json
```

- **業務PCのアプリ**は `127.0.0.1` でのみ待ち受け、`Host` / `Origin` が `localhost:49849` 以外のリクエストは全て 403（DNS リバインディング・他サイトからの読み書き対策。CORS ヘッダーも返さない）。インターネットには公開しない
- **中継サーバー**は業務PCが止まっている間の受け渡し場所。保存するのは暗号文と2台分の公開鍵のみで、内容は読めない
- やり取りできるのは**ペアリング済みの2台（`work` / `personal`）同士のみ**

### セキュリティ

| 対策 | 内容 |
|------|------|
| エンドツーエンド暗号 | 送信ごとの一時 ECDH(P-256) 鍵 × 受信側の暗号鍵 → HKDF-SHA256 → AES-256-GCM（`relay/public/e2e-crypto.js`） |
| 送信元の真正性 | 送信側の署名鍵（ECDSA P-256）でヘッダー＋暗号文に署名。受信側は署名検証に成功したものだけ復号・保存 |
| 中継サーバーの利用制限 | 全 API リクエストをデバイスの署名鍵で署名（時刻 ±5 分、変更系はナンス再利用不可）。未登録の鍵・第三者は 401 |
| ペアリング | Worker シークレット `PAIRING_CODE`（16文字以上）を知っている場合のみ、各デバイス枠に1回だけ登録可能。10回失敗で1時間ロック |
| 鍵のすり替え検知 | 相手の公開鍵は初回取得時に固定（業務PC: `inbox/relay.json`、私用デバイス: IndexedDB）。変わっていたら送受信を停止。両端末に表示される鍵指紋を目視で照合する |
| 業務PCでの厳格な認証 | 受信・閲覧・送信・削除・ペアリングは、`http://localhost:49849` 直接アクセス かつ WebAuthn（Windows Hello / パスキー、生体認証/PIN 必須）を通過したセッション（15分、HttpOnly / SameSite=Strict）でのみ可能。プロキシ転送ヘッダー付きのアクセスは 403 |
| WebAuthn デバイス登録 | サーバー起動コンソールに表示される使い捨ての登録コードが必要（5回失敗で15分ロック） |
| 持ち込みデータの無害化 | 添付は常に `application/octet-stream` + `Content-Disposition: attachment` で配信。「メモに追記」は外部由来の本文をコードブロックで囲んで `memo.md` に追記（HTML として描画させない） |
| 中継上の保持期間 | 受信した業務PCは保存後に中継サーバーから削除。未受信のものも 30 日で自動削除 |

### 上限

- 1件あたり: 本文 100,000 文字、添付 10 件・合計 5MB
- 中継サーバーの受信待ち: 宛先ごとに 100 件
- 業務PCのローカル受信箱: 500 件

### 中継サーバーのデプロイ（初回のみ・私用PCなどで実施）

```bash
cd relay
npx wrangler login
npx wrangler kv namespace create RELAY      # 出力された id を wrangler.toml の kv_namespaces.id に設定
npx wrangler secret put PAIRING_CODE        # 長いランダム文字列（例: openssl rand -base64 24）を入力
npx wrangler deploy                         # https://daily-notes-relay.<アカウント>.workers.dev が発行される
```

- デバイスを登録し直す場合は、KV から `device:work` / `device:personal` を削除する（`npx wrangler kv key delete --binding RELAY device:personal`）
- 追加で Cloudflare Access 等によるアクセス制限をかけてもよい（業務PCからは API `/v1/*` に到達できる必要がある）

### 初回セットアップ

1. 業務PCで `node app/server.js` を起動し、コンソールの「受信箱デバイス登録コード」を確認
2. `http://localhost:49849` を開き、メモ欄の「📥 受信箱」→ 登録コードを入力 →「このデバイスを登録」→ Windows Hello で認証
3. 受信箱画面で中継サーバーURLと `PAIRING_CODE` を入力し「中継サーバーとペアリング」
4. 私用デバイスで中継サーバーURLを開き、`PAIRING_CODE` を入力して「ペアリング」
5. 両方の画面の鍵指紋（業務PC / 私用デバイス）が一致していることを確認

### 使い方

- 私用デバイス: 中継サーバーURLを開き、メモ・ファイルを「暗号化して送信」。業務PCから届いたものは「業務PCから届いたもの」に表示される
- 業務PC: 「📥 受信箱」→ Windows Hello で認証 →「中継サーバーから受信」。受信したものはローカルに保存され、「メモに追記」「削除」できる。「私用デバイスへ送る」で逆方向にも送信できる

### 保存先（業務PC）

| データ | 保存先 |
|--------|--------|
| 受信アイテム | `inbox/items/<日時-ID>/item.json` と `0.bin`, `1.bin`, … |
| WebAuthn 登録デバイスの公開鍵 | `inbox/auth.json` |
| 中継サーバーURL・私用デバイスの公開鍵（固定） | `inbox/relay.json` |
| 業務PCの秘密鍵（署名・暗号） | `inbox/keys.json`（ファイル権限 600） |

- 既定は `my-task/inbox/`（`.gitignore` 済み）。環境変数 `INBOX_DIR` で変更可能
- 業務PCがプロキシ経由でしか外部に出られない場合、Node.js の `fetch` はプロキシ設定を自動では使わない。Node.js 24 以降なら `NODE_USE_ENV_PROXY=1` と `HTTPS_PROXY` を設定して起動する

---

## 外部依存

| ライブラリ | 用途 | 読込方法 |
|------------|------|----------|
| marked.js | Markdownレンダリング | CDN (`cdn.jsdelivr.net`) |

サーバー側はNode.js標準モジュールのみ使用（npm install不要）。
