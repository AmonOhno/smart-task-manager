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

## 受信箱（私用デバイス → 業務PC）

業務PCを開かない日に私用デバイスからメモ・ファイルを送り、業務PCでは Windows Hello 認証後に受信してローカルフォルダへ保存する仕組みを `relay/`（Cloudflare Workers 配信のブラウザ版）として用意しています。
業務PCにソースを置く必要はなく、このタスク管理アプリとは独立しています。詳細は [relay/README.md](relay/README.md) を参照。

## データの管理

- `data/` は `.gitignore` で無視されている
- `data/` 内は独立した `my-task-data` リポジトリとして管理する
- ユーザーデータのコミット履歴は `my-task-data` 側で管理する
