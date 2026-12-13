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
| ポート | 49849 |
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
| GET | `/drop` | 受信箱への送信ページ（外部端末用） |
| POST | `/api/inbox/drop` | 受信箱へ送信（ドロップ用トークン必須・書き込み専用） |
| GET | `/api/inbox/status` | 受信箱の登録・認証状態（localhost のみ） |
| POST | `/api/inbox/register/options`, `/api/inbox/register/verify` | デバイス登録（WebAuthn、登録コード必須、localhost のみ） |
| POST | `/api/inbox/login/options`, `/api/inbox/login/verify` | デバイス認証（WebAuthn、localhost のみ） |
| POST | `/api/inbox/logout` | 受信箱セッションの失効 |
| GET | `/api/inbox/items` | 受信アイテム一覧（要デバイス認証） |
| GET | `/api/inbox/items/:id/files/:index` | 添付ファイルのダウンロード（要デバイス認証） |
| POST | `/api/inbox/items/:id/delete` | 受信アイテム削除（要デバイス認証） |
| POST | `/api/inbox/drop-token` | ドロップ用トークンの発行・再発行（要デバイス認証） |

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
│   ├── inbox-server.js     # 受信箱 API（送信・閲覧・認証）
│   ├── webauthn.js         # WebAuthn 検証（依存なし）
│   ├── inbox-ui.js         # 受信箱ダイアログ（業務PC側）
│   ├── drop.html / drop.js # 受信箱への送信ページ（外部端末側）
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

業務PCを開かない日（土日など）に、私用端末からメモやファイルを業務PCへ送るための機能。

### 仕組み

| 操作 | どこから | 必要なもの |
|------|----------|------------|
| 送信（書き込みのみ） | パブリックURL経由の任意の端末（`/drop`） | ドロップ用トークン |
| 閲覧・ダウンロード・削除・メモへの追記 | 業務PC上の `http://localhost:49849` のみ | WebAuthn デバイス認証（Windows Hello / パスキー） |
| ドロップ用トークンの発行・再発行 | 同上 | 同上 |
| デバイスの登録 | 同上 | サーバー起動コンソールに表示される登録コード |

- 送信画面からは、送信済みの内容・タスク・ノートは一切見えない（書き込み専用）
- 閲覧系 API は、ループバック接続・`Host: localhost`・プロキシ転送ヘッダー（`X-Forwarded-For`, `CF-Connecting-IP` 等）なし、の場合のみ受け付ける。トンネル経由のアクセスは 403
- デバイス認証は WebAuthn（RP ID `localhost`）。本人確認（UV: 生体認証/PIN）必須。`127.0.0.1` ではなく `localhost` で開く必要がある
- 認証後のセッションは 15 分（HttpOnly / SameSite=Strict Cookie、サーバー再起動で失効）。「ロック」で即時失効
- 登録コードは起動ごとに生成され、登録に成功するたびに再発行（コンソールに表示）。5 回失敗で 15 分ロック
- ドロップ用トークンはハッシュのみ保存。20 回失敗で 15 分間受付停止
- 上限: 本文 100,000 文字、添付 10 件・合計 10MB／件、受信箱 200 件
- 添付ファイルは常に `application/octet-stream` + `Content-Disposition: attachment` で配信（ブラウザ内で表示・実行しない）
- 「メモに追記」は外部由来の本文をコードブロックで囲んで `memo.md` に追記する（HTML として描画させない）

### 初回セットアップ

1. 業務PCで `node app/server.js` を起動し、コンソールの「受信箱デバイス登録コード」を確認
2. `http://localhost:49849` を開き、メモ欄の「📥 受信箱」→ 登録コードを入力 →「このデバイスを登録」→ Windows Hello で認証
3. 「ドロップ用トークンを発行」→ 表示されたトークンを私用端末に控える（再表示不可。紛失時は再発行）
4. 私用端末で `<パブリックURL>/drop` を開きトークンを入力（`<パブリックURL>/drop#t=<トークン>` をブックマークしても可。`#` 以降はサーバーに送信されない）

### 保存先

| データ | 保存先 |
|--------|--------|
| 受信アイテム | `inbox/items/<日時-ID>/item.json` と `0.bin`, `1.bin`, … |
| 登録デバイスの公開鍵・トークンのハッシュ | `inbox/auth.json` |

- 既定は `my-task/inbox/`（`.gitignore` 済み）。環境変数 `INBOX_DIR` で変更可能

### 設定（環境変数）

| 変数 | 内容 |
|------|------|
| `INBOX_DIR` | 受信箱の保存先フォルダ |
| `INBOX_PUBLIC_DROP_ONLY=1` | パブリックURL経由のアクセスを `/drop` と送信 API のみに制限し、タスク・ノート等の既存画面/API を 403 にする（推奨） |

---

## 外部依存

| ライブラリ | 用途 | 読込方法 |
|------------|------|----------|
| marked.js | Markdownレンダリング | CDN (`cdn.jsdelivr.net`) |

サーバー側はNode.js標準モジュールのみ使用（npm install不要）。
