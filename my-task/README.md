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

## 受信箱（添付エリア）

業務PCを開かない日に、私用デバイス ↔ 業務PC でメモ・ファイルをやり取りできます。

- 業務PCのアプリは引き続き `localhost` のみ（インターネットには公開しない）
- 受け渡しは Cloudflare Workers の中継サーバー（`relay/`）経由。内容は端末側でエンドツーエンド暗号化され、中継サーバーは読めない
- やり取りできるのはペアリング済みの私用デバイスと業務PCの2台だけ
- 業務PCでの受信・閲覧は Windows Hello 等のデバイス認証後のみ

中継サーバーのデプロイと初回セットアップは [app/docs/spec.md](app/docs/spec.md#受信箱添付エリア) を参照。

## データの管理

- `data/` は `.gitignore` で無視されている
- `data/` 内は独立した `my-task-data` リポジトリとして管理する
- ユーザーデータのコミット履歴は `my-task-data` 側で管理する
