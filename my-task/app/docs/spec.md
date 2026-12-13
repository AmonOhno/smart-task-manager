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

## 外部依存

| ライブラリ | 用途 | 読込方法 |
|------------|------|----------|
| marked.js | Markdownレンダリング | CDN (`cdn.jsdelivr.net`) |

サーバー側はNode.js標準モジュールのみ使用（npm install不要）。
