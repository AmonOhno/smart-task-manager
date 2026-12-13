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

業務PCを開かない日に、私用端末から `<パブリックURL>/drop` でメモ・ファイルを送れます（書き込み専用）。
送られた内容は、業務PC上の http://localhost:49849 で「📥 受信箱」を開き、Windows Hello 等のデバイス認証を通した後にのみ閲覧できます。
初回セットアップと仕様は [app/docs/spec.md](app/docs/spec.md#受信箱添付エリア) を参照。

パブリックURLからはタスク等を見せず送信ページだけ公開する場合は、次のように起動します。

```powershell
$env:INBOX_PUBLIC_DROP_ONLY = "1"; node app/server.js
```

## データの管理

- `data/` は `.gitignore` で無視されている
- `data/` 内は独立した `my-task-data` リポジトリとして管理する
- ユーザーデータのコミット履歴は `my-task-data` 側で管理する
