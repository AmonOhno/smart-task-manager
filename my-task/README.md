# Daily Notes & Tasks

タスク管理と日次メモを一画面で行えるローカルWebアプリケーション。

## リポジトリ構成

- `my-task` (`ohno-a_worksap/my-task`): アプリ基盤（HTML/CSS/JS/サーバー）
- `my-task-data` (`ohno-a_worksap/my-task-data`): ユーザーデータ（`task.md`, `memo.md`, `notes/`）

## セットアップ

```powershell
git clone https://github.com/ohno-a_worksap/my-task.git
git clone https://github.com/ohno-a_worksap/my-task-data.git my-task/data
cd my-task
```

## 起動

```powershell
node app/server.js
```

ブラウザで http://localhost:49849 を開く。

## データの管理

- `data/` は `.gitignore` で無視されている
- `data/` 内は独立した `my-task-data` リポジトリとして管理する
- ユーザーデータのコミット履歴は `my-task-data` 側で管理する
