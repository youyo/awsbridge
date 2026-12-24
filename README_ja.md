# awsbridge

[English](README.md) | 日本語

Bridge AI agents to AWS.

awsbridge は、Cloudflare Access で認証された利用者の身元を、利用者ごとの AWS の一時認証情報に変えます。動くのは、自分自身が OIDC の issuer になる Cloudflare Worker です。Worker が利用者のために短命の JWT に署名し、AWS STS（`AssumeRoleWithWebIdentity`）がそれを対象のアカウントのロールの認証情報に引き換えます。Worker には長期の AWS のアクセスキーを置きません。

> 開発初期段階です。設計は [docs/specs/architecture.md](docs/specs/architecture.md) にあります。下の手順のうち「まだ実行していない」「未測定」と書いたものは、例として読んでください。

前身: [youyo/aws-mcp-gateway](https://github.com/youyo/aws-mcp-gateway)

## awsbridge でできること

awsbridge は MCP の中継です（`src/index.ts`、[`wrangler.jsonc`](wrangler.jsonc)）。利用者の身元を利用者ごとの AWS 一時認証情報（STS）に変換し、SigV4 署名して AWS MCP Server へ中継します。Cloudflare MCP Portal の背後に置くことを前提としています。引数 `aws_profile` で AWS アカウントを切り替えられます。

利用者をチームに分けて権限を割り当てる別の入口（`/t/<team>/mcp`）もあります。実物の AWS・Cloudflare では未確認です（[チーム方式](#チーム方式tteammcp実物では未確認)）。何もしなければ、この入口は存在しません。

対象のアカウントには、MCP 用のロールを 2 つ置きます。読み取り専用の `FederatedAwsBridgeMcpViewer` と、デバッグ用の `FederatedAwsBridgeMcpDebugger` です（「AWS 側（対象アカウントごと）」）。

## コンソールログインの廃止と片付け

コンソールログインは上流から外しました。MCP の中継は変わりません。設定・secret の名前・IAM の OIDC プロバイダーと audience・スタック・タスク名は同じです。MCP の中継だけを使っているなら、することはありません。

コンソールログインが残っている最後の版は、注釈つきのタグ `console-login-final` とブランチ `archive/console-login` にあります。コンソールログインの節（セットアップ・日々の運用・発行の停止・棚卸し）は、タグ `console-login-final` の版の README と仕様にあります。手元で読むなら、たとえば次のようにします。

```sh
git fetch upstream --tags && git show console-login-final:README_ja.md
```

**下流のリポジトリでコンソールログインを動かしていたなら、外した版を取り込む前に片付けが必要です。** デプロイ済みのコンソールの Worker・Access のアプリ・IAM の OIDC プロバイダーとロールは、コードが無くなっても残り、ロールはコンソールの issuer を信じ続けます。外した版を merge すると、片付けに使う道具（停止・照合・外からの確認・鍵のタスク）も無くなります。

下流のリポジトリでの順序です。

1. まず、upstream の `main` を pull せず、タグを取得して、タグまでを merge して止めます。

   ```sh
   git fetch upstream --tags && git merge console-login-final
   ```

2. 下流のリポジトリで、自分の退避タグを打ちます。
3. その版で片付けます。片付けの骨子と各段のコマンドは、タグの版の README にあります（この節と同じ見出しの節と、そこから参照する節）。
4. 片付けが終わってから、upstream の `main` を取り込みます。

片付けは、上流のタグの作業ツリーではなく、下流のリポジトリで行います。下流の設定・状態ファイル・mise の設定が要るためです。

決まりです（段の番号は、タグの版の README の片付けの骨子のものです）。

- IAM の OIDC プロバイダーを消して、不在を確かめるまで、issuer のホスト（Worker・Custom Domain・DNS のレコード）を手放しません。プロバイダーが残っている間、ロールはそのホストを URL で信じているので、ホストを手に入れた者が、ロールの受け入れるトークンを発行できてしまうためです。
- どの段も、固定の時間を待たずに、拒否または不在を確かめて完了にします（2 段目の revoke の前の待ちは目安です。確かめるのは 3 段目の最後の照合です）。
- スタックの削除が `DeleteConflict` で止まる原因は、CloudFormation の外で足したインラインポリシーです。停止のためのものではないインラインポリシーから先に外します。停止のためのインラインポリシー（revoke と 1 人停止の Deny）は、そのロールの最長のセッション（`MaxSessionDuration`）が切れるまで外しません。起点は、新しい発行の停止を確かめた時刻（`503 login_disabled` の確認）と、最後の revoke の時刻（やり直したなら、やり直したときの時刻）の、遅いほうです。早く外すと、発行済みのセッションと `aws login` が、再ログインなしで戻ります。外す直前に、新しい発行ができないこと（`503 login_disabled`）をもう一度確かめます。プロバイダーがまだあるので、新しい発行を止めているのは Worker のスイッチだけだからです（停止を解く条件は、タグの版の仕様にあります）。確かめたら外し、すぐにスタックの削除をやり直して、ロールが無いことを確かめます。
- 待てないなら、削除が止まったロールは、停止のポリシーを付けたまま残します。そのようなロールが残る間、片付けは未完了です。そのロールの信頼ポリシーに `sts:AssumeRoleWithWebIdentity` の Deny を足し（タグの版の README の「ロールの信頼ポリシーでの拒否」）、プロバイダーの不在を確かめるまで issuer のホストを手放しません（上の決まりのままです）。そのロールのせいで base の StackSet が消せない場合があるかは未確認です。

確かめたことと、未確認のことです。

- 個人の検証環境で 1 回確かめました（環境ごとに確かめ直してください）。Custom Domain は Worker と一緒に消えます。テンプレートの外のインラインポリシーがあっても、スタックの削除は止まりません。
- 未確認です。ロールとプロバイダーを消したあと、発行済みのセッションと `aws login` のリフレッシュトークンがいつまで使えるか。revoke と Deny はリフレッシュトークンを無効にしません。
- この順序は、通しでは試していません。骨子として読み、各段を自分の環境で確かめてください。

## 上流と下流

このリポジトリは**上流**です。OSS で、コード・テンプレート・道具と、値がプレースホルダー（`example.com`・`111111111111`）の設定の例だけを持ちます。本番はここからは動かしません。

本番は private の**下流**リポジトリから動かします。下流は awsbridge の clone で、awsbridge を `upstream` のリモートとして残し、自分のファイルを足します。実際のホスト・アカウント ID・email・鍵は下流にだけ置きます（秘密は gitignore したファイルにだけ置きます）。

| | 上流（このリポジトリ） | 下流（private） |
|---|---|---|
| 持つもの | Worker、CloudFormation のテンプレート、参考の Terraform、mise のタスク、例（`config/*.example.json`、`example.com` を書いた `wrangler*.jsonc`） | `wrangler.<name>.jsonc`、`mise.<name>.toml`、`.miserc.toml`、`deploy/profiles.json` |
| 持たないもの | 実際のホスト・アカウント ID・email・鍵 | 上流のファイルの編集（新しいファイルを足すだけなので、`git pull` で衝突しない） |
| 秘密 | なし | `mise.local.toml` と `.secrets/`（gitignore。コミットしない） |

下流リポジトリの組み方の順番は「下流リポジトリでの運用」に書きました。

## 構成

Cloudflare 側（Worker）と AWS 側（CloudFormation）は完全に分かれています。Worker のデプロイは AWS を呼ばず、CloudFormation のデプロイは Cloudflare を呼びません。対象の AWS アカウントには CloudFormation だけを流せば足ります。AWS のアカウントが issuer を信頼するのは IAM の OIDC プロバイダーを通してだけで、issuer のホストは 1 つの Worker が出します。

全体像（流れの詳細は下にあります）:

```mermaid
flowchart LR
  client["MCP クライアント<br/>（例: Claude）"]
  subgraph cf["Cloudflare"]
    portal["MCP Server Portal"]
    accessMcp["Access<br/>（MCP の接続用ホスト）"]
    mcpWorker["MCP Worker<br/>wrangler.jsonc"]
  end
  subgraph aws["対象の各 AWS アカウント"]
    sts["STS<br/>AssumeRoleWithWebIdentity"]
    mcpRoles["OIDC プロバイダーと MCP のロール<br/>infra/aws/awsbridge.yaml"]
  end
  awsMcp["AWS MCP Server<br/>（対象アカウントの AWS API を呼ぶ）"]
  client --> portal --> accessMcp --> mcpWorker
  mcpWorker -- "5 分の JWT" --> sts
  mcpWorker -- "SigV4" --> awsMcp
  sts --- mcpRoles
  sts -. "Issuer の文書を読む" .-> mcpWorker
```

### MCP の中継

```
MCP クライアント（Claude など）
  │
  ▼
Cloudflare MCP Portal ─▶ Cloudflare Access（接続先のホストのアプリ）
  │  https://awsbridge-mcp.example.com/mcp
  ▼
MCP の Worker（wrangler.jsonc）
  │ 1. Access JWT を検証し（ACCESS_AUD）、email を取る
  │ 2. SIGNING_JWK で 5 分の JWT に署名する（issuer = AWSBRIDGE_ISSUER）
  │ 3. 選ばれた aws_profile のロールで STS AssumeRoleWithWebIdentity
  │ 4. 要求に SigV4 で署名して中継する
  ▼
AWS MCP Server ─▶ 対象のアカウントの AWS の API

STS は https://awsbridge-oidc-mcp.example.com/.well-known/* を読む（公開。同じ Worker が出す）
対象のアカウントごと: infra/aws/awsbridge.yaml（IAM の OIDC プロバイダー + MCP 用のロール 2 つ）
```

### ホスト

| ホスト（例） | Worker | 用途 | Access |
|---|---|---|---|
| `awsbridge-mcp.example.com` | MCP | MCP の接続先（`/mcp`） | 守る。アプリの AUD が Worker の `ACCESS_AUD` |
| `awsbridge-oidc-mcp.example.com` | MCP | MCP の issuer（`/.well-known/*`） | 公開（STS が読む）。ほかのパスは 401 |

- 本番の設定（MCP の Worker の `env.prod`）は、Cloudflare のアカウントにあるゾーンの Custom Domain を使い、`workers_dev` と `preview_urls` を `false` にして、Access を経由しない入口を閉じます。workers.dev を使うのは試用の設定 `env.dev` だけです。
- 接頭辞 `awsbridge-oidc-` は、issuer だけのホストの目印で、持ち主も示します。同じドメインで別の仕組みの OIDC を立てたときに、issuer ごとの持ち主が分かるようにするためです。
- **issuer のホストは、IAM の OIDC プロバイダーが信頼する相手です。** これを乗っ取った者は、AWS が受け付けるトークンを発行できます。ドメインの自動更新を有効にし、レジストラでドメインをロックし、ゾーン（DNS・Routes・Custom Domain）の編集と Worker のデプロイができる人を絞ってください。

## 下流リポジトリでの運用

実運用は private の下流リポジトリで行う想定です。awsbridge を `upstream` として登録して更新を pull し続けます。**上流のファイルは一切編集せず、新しいファイルを足すだけ**で自分の環境にデプロイできます（`git pull` で衝突しません）。以下の `<name>` は環境名です（例 `awsbridge-mcp`）。

### 初回の順番の全体像

1. 下流リポジトリを作り、ファイルを足します（下の手順 1〜4）。
2. MCP の中継: 「MCP の中継のセットアップ」の「初回の順序」に従います。
3. 動き始めたら、署名鍵を「鍵の差し替え」の手順で、間隔を決めて差し替えます。

### 手順

1. 下流リポジトリを作り、上流を取り込む。

```
git clone <awsbridge の URL> my-awsbridge && cd my-awsbridge
git remote rename origin upstream
git remote add origin <private リポジトリの URL>   # 下流の push 先
```

2. MCP の Worker 用に `wrangler.<name>.jsonc` を足す（コミットする。ロール ARN は秘密ではない）。`main` などは上流の `wrangler.jsonc` と同じ値にし、`name` / `workers_dev` / `preview_urls` / `routes` / `alias` だけ自分用にします。`alias` で、プロファイル一覧の JSON（例のすぐあとで説明する `deploy/profiles.json`）をモジュール `awsbridge:profiles` として差し替えます。env セクションは使いません（値はダミーです）。

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "awsbridge-mcp",
  "main": "src/index.ts",
  "compatibility_date": "2026-07-21",
  "compatibility_flags": ["nodejs_compat"],
  "observability": { "enabled": true },
  "workers_dev": false,
  "preview_urls": false,
  "routes": [
    { "pattern": "awsbridge-mcp.example.com", "custom_domain": true },
    { "pattern": "awsbridge-oidc-mcp.example.com", "custom_domain": true }
  ],
  "alias": { "awsbridge:profiles": "./deploy/profiles.json" }
}
```

   `awsbridge-mcp.example.com` が MCP の接続先、`awsbridge-oidc-mcp.example.com` が issuer のホスト（`AWSBRIDGE_ISSUER=https://awsbridge-oidc-mcp.example.com`）です。どちらも自分のドメインに置き換えます。workers.dev で試すだけなら、`workers_dev` を `true` にし、`preview_urls` と `routes` を外します。

   `deploy/profiles.json` の形式は「マルチアカウント」の JSON と同じです（コミットする。ロール ARN は秘密ではない）。上流の `config/profiles.example.json` をコピーして書き換えると早いです。

3. 下流用の mise 設定ファイルを足す。`mise.<name>.toml` と、それを有効にする `.miserc.toml` の 2 つです（どちらもコミットする。秘密値は入れない）。

```toml
# mise.awsbridge-mcp.toml
[env]
AWSBRIDGE_WRANGLER_CONFIG = "wrangler.awsbridge-mcp.jsonc"
AWSBRIDGE_WRANGLER_ENV = ""                      # 空 = --env を付けない（未設定だと上流の dev になる）
AWSBRIDGE_STACK_NAME = "awsbridge-mcp"
AWSBRIDGE_KEY_FILE = ".secrets/awsbridge-mcp-signing-key.json"   # 環境ごとに別の鍵にする
# AWS_PROFILE = "<デプロイに使う AWS CLI プロファイル>"
# AWSBRIDGE_AUDIENCE = "awsbridge"               # 変える場合は Worker の var STS_AUDIENCE も揃える
```

```toml
# .miserc.toml
env = ["awsbridge-mcp"]
```

4. 秘密値と環境固有値を `mise.local.toml`（gitignore。コミットしない）に書く。`AWSBRIDGE_ISSUER`（issuer の URL。例 `https://awsbridge-oidc-mcp.example.com`）、`AWSBRIDGE_ALLOWED_SUBJECTS`、`AWSBRIDGE_DEBUG_ALLOWED_SUBJECTS`、`AWSBRIDGE_ACCESS_TEAM_DOMAIN`、`AWSBRIDGE_ACCESS_AUD` など（「`mise.local.toml` の変数」を参照）です。プロファイル一覧は `mise.local.toml` ではなく `deploy/profiles.json` に置きます。

5. MCP の中継をデプロイする（初回）。Cloudflare Access を含む全体の順は、「MCP の中継のセットアップ」の「初回の順序」です。

```
mise run keygen                                               # AWSBRIDGE_KEY_FILE に署名鍵を生成
AWSBRIDGE_WRANGLER_DEPLOY_MODE=deploy mise run deploy:worker  # 初回は wrangler.<name>.jsonc で明示の経路（Worker と Custom Domain を作る）→ secrets を登録
AWS_PROFILE=<対象> mise run deploy:aws                         # アカウントごとに CloudFormation を流し、出力 ReadOnlyRoleArn / DebugRoleArn を deploy/profiles.json に書く
mise run deploy:worker                                        # プロファイル一覧をバンドルする（既定の経路）
```

6. 上流の更新を取り込む。

```
git pull --no-rebase upstream main
```

### 注意

- **署名鍵は環境ごとに分ける。** 上流の開発用デプロイと同じ鍵・同じ issuer を使い回さないでください（`AWSBRIDGE_KEY_FILE` を別パスにする）。鍵の入れ替えは「署名鍵のローテーション（MCP の中継）」の手順（`mise run key:prepare` → `secrets` → 待つ → `key:activate` → `secrets` → 待つ → `key:retire` → `secrets`）で止めずに行えます。
- **issuer（issuer の URL）が環境ごとに変わる**ので、IAM OIDC プロバイダーとロールを作る CloudFormation スタックも環境ごとに別です（`AWSBRIDGE_STACK_NAME` を分ける）。同じアカウントに複数の環境を置くときはロール名も分ける（`AWSBRIDGE_READONLY_ROLE_NAME` / `AWSBRIDGE_DEBUG_ROLE_NAME`）。
- mise は `mise.<name>.toml` を `mise.toml` より、`mise.local.toml` を `mise.<name>.toml` より優先します。`.config/mise/conf.d/*.toml` は `mise.toml` に負けるので使えません。
- 上流の `wrangler.jsonc`（`name: awsbridge` / `env.dev`）は上流の開発用です。下流では使いません。

### セットアップ用スキル（Claude Code）

下流の private リポジトリを対話しながらセットアップする Claude Code スキルを `.claude/skills/setup-downstream/` に同梱しています（`.agents/skills/setup-downstream/` は同じファイルへのリンクです）。awsbridge を clone すればそのまま使えます（初回はフォルダーの信頼を求められます）。

```
git clone https://github.com/youyo/awsbridge <下流リポジトリ名>
cd <下流リポジトリ名> && claude
/setup-downstream <下流リポジトリ名>
```

スキルは、リモートの付け替え（`origin` → `upstream`）・下流リポジトリの作成・Worker のデプロイ・CloudFormation・Cloudflare Access/Portal・動作確認を順に案内します。外部に影響する操作は、各段階で実行前に確認します。スキルはコードと一緒に版管理されるので、`git pull --no-rebase upstream main` で下流にも更新が届きます。

## Worker のデプロイの経路（既定と明示）

`scripts/wrangler.sh deploy` は、指定がなければ**既定の経路**を通ります。`wrangler versions upload` を流し、出力から Version ID を取り出して `wrangler versions deploy <version-id>@100% --yes` を流します。変わるのは Worker のコード・vars・バインディングだけです。Custom Domain と Route（triggers）は同期しないので、トークンにゾーンの権限は要りません。日常のデプロイは「その Worker だけの Individual Workers Editor で、ゾーンの権限なし」のトークンで足ります。作り方は[日常のデプロイ用のトークンの作り方](#日常のデプロイ用のトークンの作り方)に書きました。

MCP の Worker は `mise run deploy:worker` がこれを使います。

- 理由: ゾーンの Workers Routes Write を持つトークンは、ほかの Worker の Custom Domain のホストに Route を足して応答を奪えるためです。日常のデプロイは、その権限を持たないトークンで行います。
- 引数: `--var`・`--message`・`--tag`・`--outdir`・`--minify`・`--keep-vars` など、`wrangler versions upload` が受け付けるものを引き継ぎます。`--config` と `--env` は、これまでどおり `AWSBRIDGE_WRANGLER_CONFIG` / `AWSBRIDGE_WRANGLER_ENV` で渡します。`versions upload` が受け付けない引数（`--routes` など）が来たら、黙って捨てずにエラーで止めます。出力から Version ID が取れなければ exit 1 で、`versions deploy` は流しません。
- `deploy --dry-run`（ビルド系のタスクが使う）は、これまでどおり `wrangler deploy --dry-run` を流します。何も書き込みません。
- **明示の経路**: `AWSBRIDGE_WRANGLER_DEPLOY_MODE=deploy` を指定すると `wrangler deploy` を流し、triggers（Custom Domain・Route）と workers.dev・Preview URL の設定も同期します。初回のデプロイ（`versions upload` は、まだ無い Worker を作れません）と、Custom Domain や Route の追加・変更・削除（`workers_dev` / `preview_urls` の変更を含む）のときに使います。ゾーンの権限を持つ、利用者自身の短命のトークンで流し、終わったらトークンを破棄します。

  ```
  AWSBRIDGE_WRANGLER_DEPLOY_MODE=deploy CLOUDFLARE_API_TOKEN=<短命のトークン> mise run deploy:worker
  ```

- **ゾーンの権限がないトークンで `wrangler deploy` を流さないでください。** コードの upload を先に行い、あとの triggers の段で失敗するため、**新しいコードが本番に出たあとでも**コマンドは失敗の終了コードで終わります。この失敗は「デプロイされたが triggers は同期されていない」と読みます。
- `versions upload` は Worker の `workers_dev` と `preview_urls` を変えません。これらは直前の明示の `wrangler deploy` で設定した状態のままです。そのときに `false` になっていることを確かめてください（このリポジトリの設定は、どちらも `false` に固定しています）。
- Worker の Custom Domain と Route は、明示の経路でしか変わりません。

### 日常のデプロイ用のトークンの作り方

「その Worker だけの Individual Workers Editor で、ゾーンの権限なし」のトークンは、Cloudflare の Workers の権限で、アカウント所有の API トークンに、Worker 1 つの範囲で Editor を付けたものです。Editor は既存の Worker のコード・設定・バージョンを更新してデプロイできますが、Worker の作成と削除はできません（[Workers の権限](https://developers.cloudflare.com/workers/authorization/workers/)）。

できること・できないこと（公式の記述による）:

- 既存の Worker の `wrangler deploy`、`wrangler versions upload`、`wrangler versions deploy` は、その Worker への Editor で足ります（公式の記述による）。このリポジトリの既定の経路をこのトークンで流した結果は、このリポジトリでは確かめていません。
- Worker の新規作成には、Workers 全体の Admin が要ります。存在しない Worker には範囲を指定できないので、トークンは初回のデプロイ（上の明示の経路）のあとに作ります。
- Route の変更にはゾーンの Workers Routes Write が要ります。Custom Domain は、Worker ごとの権限に対応していません。どちらも日常のトークンではできないのが狙いです。
- `wrangler login`（OAuth）は、Worker ごとの範囲に対応していません。このトークンは `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` の環境変数で渡します（[Workers の認可](https://developers.cloudflare.com/workers/authorization/)）。

**公式の経路（ダッシュボード）**: Manage Account > Account API Tokens で、アカウント所有のトークンを作り、scope を **Specified Workers** にして対象の Worker を選び、role に **Editor** を付けます（[変更履歴 2026-09-15](https://developers.cloudflare.com/changelog/post/2026-09-15-granular-worker-permissions/)）。選べればこれで足ります。

**補助の経路（API）**: 上の画面で Worker を選べない環境では、API で作れます。ダッシュボードでは作れない、という意味ではありません。

1. 作成用のトークンを作ります。Account > Account API Tokens > Edit だけを付け、期限は短く（当日）します（API のリファレンスでは `Account API Tokens Write` と書かれています。[作り方](https://developers.cloudflare.com/fundamentals/api/how-to/create-via-api/)）。作るトークンの権限は、作る人の権限の範囲内に限られます。値は環境変数 `CREATOR_TOKEN` に入れ、コマンド行には書きません。下の例は、トークンを curl の引数に載せないよう（ほかのユーザーにプロセスの引数として見えないよう）、ヘッダーをシェルの組み込みの `printf` から渡します（bash・zsh）。

   ```
   auth_header() { printf 'Authorization: Bearer %s\n' "$CREATOR_TOKEN"; }
   ```
2. script tag を取ります。リソースに書くのは Worker の名前ではなく、変わらない ID である `tag` です（`id` は名前です）。

   ```
   curl -sS -H @<(auth_header) \
     "https://api.cloudflare.com/client/v4/accounts/<account_id>/workers/scripts" \
     | jq '.result[] | select(.id == "<worker の名前>") | .tag'
   ```

   この一覧には、Workers の権限のどれか（たとえば Workers Scripts Read）が要ります。作成用のトークンには付いていないので、その権限を持つ自分のトークンで取るか、作成用のトークンに足します。

   [Workers scripts の API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/list/)
3. 権限グループの ID を取ります。`name` は変わりうるので、ポリシーには `id` を書きます。一覧から、Worker 1 つの Editor に当たるものを選びます（`is_selectable` が true のもの）。探すときの目安は、`List Worker Scripts` の API リファレンスが受け付ける権限として挙げている `Individual Workers Editor` です。

   ```
   curl -sS -H @<(auth_header) \
     "https://api.cloudflare.com/client/v4/accounts/<account_id>/tokens/permission_groups" \
     | jq '.result[] | select(.name | test("Worker"; "i")) | {id, name, scopes, is_selectable}'
   ```

   [permission_groups の API](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/subresources/permission_groups/methods/list/)
4. トークンを作ります。リクエストの本体を `policy.json` に書きます。

   ```
   {
     "name": "<token_name>",
     "policies": [
       {
         "effect": "allow",
         "permission_groups": [{ "id": "<permission_group_id>" }],
         "resources": {
           "com.cloudflare.api.account.<account_id>": {
             "com.cloudflare.edge.worker.script.<script_tag>": "*"
           }
         }
       }
     ],
     "expires_on": "<期限（UTC。例 2027-01-31T00:00:00Z）>"
   }
   ```

   `com.cloudflare.edge.worker.script.<script_tag>` というキーは、公式の文書に記載がありません。利用者の環境で、このキーで作れたことを確かめました。公式の文書にあるキーは、アカウントとゾーンの `com.cloudflare.api.account.…` の形です。

   値は応答の `result.value` に入ります。端末に出さず、ファイルまたは秘密情報の置き場に直接書きます。ファイルに書くときは、作る時点で本人だけが読める権限にします（`umask 077`。あとから `chmod` すると、その間ほかのユーザーが読めます）。

   ```
   curl -sS -X POST -H @<(auth_header) \
     -H "Content-Type: application/json" --data @policy.json \
     "https://api.cloudflare.com/client/v4/accounts/<account_id>/tokens" \
     | (umask 077; jq -r '.result.value' > <保存先>)
   ```

   [トークン作成の API](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/create/)
5. 範囲を確かめます。作ったトークンを `DEPLOY_TOKEN` に入れ、次を流します。アカウント所有のトークンは、`GET /accounts/<account_id>/tokens/verify` で `active` と期限を確かめられます。

   - 対象の Worker の設定の取得（`GET /accounts/<account_id>/workers/scripts/<worker の名前>/settings`）が成功する
   - ほかの Worker の一覧（`GET /accounts/<account_id>/workers/scripts`）が 403 になるか、対象の Worker だけが返る（ほかの Worker が見えたら、範囲が広すぎます）
   - Route の一覧（`GET /zones/<zone_id>/workers/routes`）が 403
   - Custom Domain の一覧（`GET /accounts/<account_id>/workers/domains`）が 403
6. 作成用のトークンを捨てます。利用者の環境では、作成用のトークン自身では自分を削除できませんでした。ダッシュボードの Account API Tokens か、別の Account API Tokens Write のトークンで削除し、`CREATOR_TOKEN` を環境から消します。期限が短いので、消し忘れても失効しますが、消すのが先です。

## MCP の中継のセットアップ

### 前提

- [mise](https://mise.jdx.dev/)（`mise install` でランタイムと cfn-lint が入ります）
- Cloudflare 側: `wrangler login` 済みのアカウント
- AWS 側: IAM と CloudFormation を操作できる権限を持つ AWS プロファイル

### ホストを決める（独自ドメインが基本）

Worker の issuer の URL は IAM の OIDC プロバイダーの URL になるので、先にホストを決めます。基本の形は、自分のドメインのホストを、issuer と MCP の接続先に分けて使います（下の `example.com` はプレースホルダーです）。1 つの MCP Worker に Custom Domain を 2 つ付けます。

| 役割 | 例 | 備考 |
|---|---|---|
| OIDC issuer | `https://awsbridge-oidc-mcp.example.com`（パスなし） | `AWSBRIDGE_ISSUER`。STS がここの `/.well-known/*` を読むので公開にする（ホストを覆う広い Access のアプリがあるなら bypass にする）。`/mcp` を含むほかのパスは、Worker が Access JWT を検証し、このホストに来た要求には付いていないので 401 になる |
| MCP の接続先 | `https://awsbridge-mcp.example.com/mcp` | MCP クライアントが接続するホスト。Access のアプリはこのホストを守り、その AUD が Worker の `ACCESS_AUD` になる |

- Worker の設定は `wrangler.jsonc` の `env.prod` です（`routes` に `custom_domain` が 2 つ。`workers_dev` と `preview_urls` は `false`）。`AWSBRIDGE_WRANGLER_ENV=prod` で選びます。下流リポジトリは、これを自前の `wrangler.<name>.jsonc` に写し、ホストを自分の値にします。
- ドメインは Cloudflare のアカウントにあるゾーンにします。Custom Domain の DNS レコードと証明書は Cloudflare が作ります。issuer のホストは「ホスト」に書いたとおりに守ってください。
- 手軽に試すだけなら workers.dev も使えます。既定の `AWSBRIDGE_WRANGLER_ENV=dev` は `awsbridge-dev` を `https://<worker>.<subdomain>.workers.dev` にデプロイし、この 1 つのホストが issuer と接続先を兼ねます。実際の運用は独自ドメインにしてください。

### 初回の順序

issuer の URL が OIDC issuer になるため、次の順で進めます。

1. Cloudflare 側: `mise run keygen` → `mise.local.toml` に `AWSBRIDGE_ISSUER`（`https://awsbridge-oidc-mcp.example.com`）・`AWSBRIDGE_WRANGLER_ENV`（`prod`）などを設定 → `cp config/profiles.example.json config/profiles.json`（ビルドに必須。中身はこの時点ではダミーのままでよい）→ `AWSBRIDGE_WRANGLER_DEPLOY_MODE=deploy mise run deploy:worker`（初回は明示の経路 `deploy` が要る。「Worker のデプロイの経路」を参照。issuer の URL を確定させる。この時点ではダミーのロール ARN なので `/mcp` は使えない）。`deploy:worker` は続けて `secrets` を流し、これは `AWSBRIDGE_ACCESS_TEAM_DOMAIN` か `AWSBRIDGE_ACCESS_AUD` が空だと止まる。手順 4 で Access のアプリができるまでは、`AWSBRIDGE_ACCESS_AUD` に仮の値（`pending` など）を置く。差し替えるまで `/mcp` は 401 になる
2. AWS 側: `AWS_PROFILE=<対象> mise run deploy:aws`（出力 `ReadOnlyRoleArn` / `DebugRoleArn` を控える）
3. プロファイル一覧を登録する。`config/profiles.json` に出力のロール ARN を書き（「マルチアカウント」）、`mise run deploy:worker` で反映する。一覧は環境変数ではなく Worker にバンドルされる JSON なので、`config/profiles.json` が無いとビルドが失敗する（未設定はエラー）
4. 接続先のホストを Cloudflare Access で守る（`infra/cloudflare` を参照）。アプリは `awsbridge-mcp.example.com` だけに置き、`awsbridge-oidc-mcp.example.com` の `/.well-known/openid-configuration` と `/.well-known/jwks.json` は公開のままにする。アプリの AUD を `AWSBRIDGE_ACCESS_AUD` に入れて `mise run secrets` を実行する。そのあと、`awsbridge-oidc-mcp.example.com` の `/mcp` が 401 になること、workers.dev と Preview URL が応答しないことを確かめる

```
mise run keygen                                               # 署名鍵を生成（.secrets/、既存なら上書きしない）
# mise.local.toml に AWSBRIDGE_ISSUER / AWSBRIDGE_ACCESS_* などを設定
cp config/profiles.example.json config/profiles.json          # プロファイル一覧（gitignore）。ロール ARN を書く
AWSBRIDGE_WRANGLER_DEPLOY_MODE=deploy mise run deploy:worker  # 初回: wrangler deploy → secrets（AWS は呼ばない）
mise run deploy:worker                                        # 2 回目から: versions upload → versions deploy → secrets
```

2 回目以降は、変更した側だけを流します。

### AWS 側（対象アカウントごと）

[infra/aws/awsbridge.yaml](infra/aws/awsbridge.yaml) を流すだけです。Worker の issuer の URL を issuer とする IAM OIDC プロバイダーと、Worker 発行の JWT で引き受ける 2 つのロール（読み取り専用 `FederatedAwsBridgeMcpViewer`、デバッグ `FederatedAwsBridgeMcpDebugger`）を作ります。Viewer（`FederatedAwsBridgeMcpViewer`）は全員が使えます。Debugger（`FederatedAwsBridgeMcpDebugger`）を誰に渡すかは、下流の設定（`DebugAllowedSubjects`）で決めます（上流は規則を持ちません）。渡すときの注意: Debugger はリモートシェルなどで実行先のロールの権限を得られ、その権限には MCP 経由の条件が付きません。

```
AWS_PROFILE=<対象> mise run deploy:aws    # CloudFormation をデプロイ（何度でも別アカウントに流せる）
AWS_PROFILE=<対象> mise run destroy:aws   # 片付け: スタックを削除
```

`AWS_PROFILE` は呼び出し側の値が優先されます（未設定なら `awsbridge`）。`AWSBRIDGE_STACK_NAME` / `AWSBRIDGE_AUDIENCE` も同様に環境変数で上書きできます（これらの既定値は `scripts/` 側にあり、`mise.toml` の `[env]` には置いていません）。一方、`mise.local.toml` や下流リポジトリの `mise.<name>.toml` に書いた値は、呼び出し側の環境変数より優先されます。対象アカウントを `AWS_PROFILE=<対象>` で切り替えたい場合は、`AWS_PROFILE` をこれらのファイルに書かないでください。

```
mise exec -- env AWS_PROFILE=<対象> AWSBRIDGE_ALLOWED_SUBJECTS="user@example.com" AWSBRIDGE_DEBUG_ALLOWED_SUBJECTS="admin@example.com" bash scripts/deploy-aws.sh
```

マネジメントコンソールや StackSets でテンプレートを直接流すこともできます。そのときのパラメーター:

| パラメーター | 説明 |
|---|---|
| `IssuerHost` | OIDC issuer のホスト、つまり `AWSBRIDGE_ISSUER` のホスト（`https://` と末尾 `/` なし。例: `awsbridge-oidc-mcp.example.com`。workers.dev の試用なら `awsbridge-dev.example.workers.dev`） |
| `Audience` | JWT の audience（既定 `awsbridge`。Worker の `STS_AUDIENCE` と一致させる） |
| `AllowedSubjects` | 読み取り専用ロールを引き受けられる利用者（カンマ区切り。下記の書式。小文字で指定） |
| `DebugAllowedSubjects` | デバッグロールを引き受けられる利用者（同じ書式。読み取り専用より絞ることを勧めます） |
| `ReadOnlyRoleName` | 読み取り専用ロール名（既定 `FederatedAwsBridgeMcpViewer`） |
| `DebugRoleName` | デバッグロール名（既定 `FederatedAwsBridgeMcpDebugger`） |
| `DebugAdditionalPolicyArns` | 任意。デバッグロールに追加で付ける管理ポリシー（カンマ区切り。空なら付けない） |
| `DebugPassableEcsTaskRoleArns` | 任意。`ecs:RunTask` でタスクに渡してよい IAM ロール ARN（カンマ区切り。ワイルドカード不可）。空なら `iam:PassRole` を付けない |
| `DebugPassableBedrockServiceRoleArns` | 任意。`bedrock:CreateEvaluationJob` / `CreateModelInvocationJob` で Bedrock の評価ジョブ・バッチ推論ジョブに渡してよい IAM ロール ARN（カンマ区切り。ワイルドカード不可）。空なら Bedrock 用の `iam:PassRole` を付けない。そのジョブ専用のロールだけを列挙してください |

デプロイ後、出力 `ReadOnlyRoleArn` / `DebugRoleArn` を控えます（`aws cloudformation describe-stacks` でも取れます）。

#### ロールの権限と注意

| ロール | 権限 |
|---|---|
| `FederatedAwsBridgeMcpViewer` | AWS 管理ポリシー `ReadOnlyAccess` + SSM パラメーターの取得（`ssm:GetParameter` / `GetParameters` / `GetParametersByPath` / `GetParameterHistory`）と Secrets Manager の値の取得（`secretsmanager:GetSecretValue` / `BatchGetSecretValue`）の明示 Deny（条件なし） |
| `FederatedAwsBridgeMcpDebugger` | `ReadOnlyAccess` + インラインポリシー（調査の読み取り強化・軽い運用操作・費用のかかる操作・接続と実行。Allow はすべて `aws:CalledViaAWSMCP = aws-mcp.amazonaws.com` の条件付き。読み取り専用ロールと同じ、SSM パラメーターと Secrets Manager の値の取得の無条件の Deny を含む）+ 任意の `DebugAdditionalPolicyArns` |

デバッグロールのインラインポリシーは、次のグループに分かれています（Allow はすべて `aws:CalledViaAWSMCP = aws-mcp.amazonaws.com` の条件付き、Resource は `*`）。削除系の操作・IAM 変更・組織変更は含みません（ただし Knowledge Bases の同期は、結果として索引の文書を消すことがあります。`Operations` を参照）。

| グループ（Sid） | 内容 |
|---|---|
| `Investigation` | `ReadOnlyAccess` より深い調査用の読み取り。Logs Insights / ログ取得 / Live Tail、X-Ray、CloudTrail（`LookupEvents`・クエリ）、Athena のクエリ実行、EC2 コンソール出力 / スクリーンショット、AWS Config の `SelectResourceConfig` / `GetResourceConfigHistory` |
| `DenySsmParameterRead` / `DenySecretsManagerRead` | **Deny**（条件なし。読み取り専用ロールと同じ）: `ssm:GetParameter` / `GetParameters` / `GetParametersByPath` / `GetParameterHistory`、`secretsmanager:GetSecretValue` / `BatchGetSecretValue`。直接の呼び出しにも AWS MCP 経由の呼び出しにも効き、`DebugAdditionalPolicyArns` で足した管理ポリシーの Allow より優先します。`kms:Decrypt` は付けません（下の注意を参照） |
| `Operations` | 副作用のある軽い運用操作（削除の API なし）: ECS の `UpdateService` / `StopTask`、EC2 の起動・停止・再起動、Lambda の同時実行数の変更、Auto Scaling の台数変更、RDS / ElastiCache の再起動、CloudFront の `CreateInvalidation`、Bedrock Knowledge Bases の同期の開始・中止（`bedrock:StartIngestionJob` / `StopIngestionJob`）。同期は削除操作ではありませんが、データソース（S3 など）から消えた文書はベクトルストアからも消えます。<br>止める・再起動する: `states:StopExecution`、`glue:BatchStopJobRun` / `StopCrawler`、`codebuild:RetryBuild` / `StopBuild`、`autoscaling:SuspendProcesses` / `ResumeProcesses`、`rds:FailoverDBCluster` / `RebootDBCluster`、`elasticache:TestFailover`、`elasticbeanstalk:RestartAppServer`。<br>止める・抑える: `cloudwatch:DisableAlarmActions` / `EnableAlarmActions`、`events:EnableRule` / `DisableRule` / `CancelReplay`、`autoscaling:SetInstanceHealth` / `EnterStandby` / `ExitStandby`、`rds:StartDBInstance` / `StopDBInstance` / `StartDBCluster` / `StopDBCluster`、`ssm:StopAutomationExecution`、`batch:CancelJob`、`codepipeline:StopPipelineExecution` |
| `CostIncurring` | **費用がかかる**操作: `bedrock:InvokeModel` / `InvokeModelWithResponseStream`（Converse を含む）/ `ApplyGuardrail` / `RetrieveAndGenerate`、`sagemaker:InvokeEndpoint` / `InvokeEndpointAsync`、`rds:CreateDBSnapshot` / `CreateDBClusterSnapshot`、`ec2:CreateSnapshot`、`lambda:PutProvisionedConcurrencyConfig`。Bedrock の評価・バッチ推論・プロンプト最適化: `bedrock:OptimizePrompt`、`CreateEvaluationJob` / `StopEvaluationJob`、`CreateModelInvocationJob` / `StopModelInvocationJob`、`CreateAdvancedPromptOptimizationJob` / `StopAdvancedPromptOptimizationJob`。Transcribe: `transcribe:StartTranscriptionJob`。スナップショットを共有する権限は含みません |
| `Execution` | 接続・実行: `ssm:SendCommand` / `StartSession` など、EC2 Instance Connect、`ecs:ExecuteCommand` / `RunTask`、`lambda:InvokeFunction`、`states:StartExecution`、`sqs:SendMessage`、`sns:Publish`、`rds-db:connect`。業務ロジック・デプロイの実行: `states:RedriveExecution` / `StartSyncExecution`、`bedrock:InvokeAgent`、`lambda:InvokeFunctionUrl`、`glue:StartCrawler` / `StartWorkflowRun`、`ssm:StartAutomationExecution`、`events:StartReplay` / `PutEvents`、`codepipeline:RetryStageExecution`。`ecs:RunTask` 用の `iam:PassRole` は別 Statement で、`DebugPassableEcsTaskRoleArns` を指定したときだけ付き、渡せるロールをその ARN、渡し先を `ecs-tasks.amazonaws.com` に限定します（空ならタスクロール無しのタスク定義だけ実行できます） |
| `PassRoleForBedrockJobs` | `bedrock:CreateEvaluationJob` / `CreateModelInvocationJob` 用の `iam:PassRole`。別 Statement で、`DebugPassableBedrockServiceRoleArns` を指定したときだけ付き、渡せるロールをその ARN、渡し先を `bedrock.amazonaws.com` に限定します（`aws:CalledViaAWSMCP` の条件も付きます）。バッチ推論も、評価ジョブと同じく `DebugPassableBedrockServiceRoleArns` で列挙したロールを渡します。Transcribe の `DataAccessRoleArn`（ロールを渡す形）は、`transcribe.amazonaws.com` 宛の `iam:PassRole` が無いので使えません |

Athena のクエリは結果バケットへの書き込み（`s3:PutObject`）が別に必要です。このポリシーには含めていないので、必要なら `DebugAdditionalPolicyArns` で足してください。

Knowledge Bases の同期（`bedrock:StartIngestionJob` / `StopIngestionJob`）も、ほかのグループと同じく Resource は `*` です。デバッグロールはアカウント内のどのリソースでも調べられることを前提にしており、ほかの操作（ECS・EC2・RDS など）も対象の ARN をパラメーターにしていないため、Knowledge Base の ARN で絞るパラメーターは設けていません（`DebugAdditionalPolicyArns` は権限を足すだけで、絞ることはできません）。対象を絞るなら、テンプレートの `Operations` の Resource を `arn:${Partition}:bedrock:${Region}:${Account}:knowledge-base/${KnowledgeBaseId}` に書き換えるか、`aws:ResourceTag` の条件を足してください。

- **デバッグロールはリモート実行相当の権限を含みます。** `ssm:SendCommand` / `ssm:StartSession` / `ecs:ExecuteCommand` はリモートシェルと同等で、秘密情報や認証情報、ファイルの内容が見えてしまうことがあります（コマンドはインスタンスやタスクのロールの権限で動き、そのロールが秘密値を読めることがあります）。`Operations` と `lambda:InvokeFunction`・`states:StartExecution`・`sqs:SendMessage`・`sns:Publish` は副作用のある処理を実行します。
- **費用がかかる操作とデプロイを伴う操作を含みます。** `CostIncurring` のモデル・推論エンドポイントの呼び出し、スナップショットの作成、プロビジョンド同時実行は課金されます（`rds:StopDBInstance` もスナップショットを作れます）。`codepipeline:RetryStageExecution` は失敗したステージを再試行し、本番へのデプロイを走らせることがあります。`events:StartReplay` / `PutEvents`、`bedrock:InvokeAgent`、`glue:StartCrawler` / `StartWorkflowRun`、`ssm:StartAutomationExecution` は、それぞれのターゲット・ジョブ・オートメーションを実行します。`glue:StartCrawler` は、クローラーの設定次第でカタログのテーブルを削除・非推奨にします。
- **Bedrock の評価ジョブ・バッチ推論・Advanced Prompt Optimization・Transcribe のジョブは、セッションを切っても走り続け、費用がかかります。** `bedrock:CreateEvaluationJob`、`CreateModelInvocationJob`、`CreateAdvancedPromptOptimizationJob`、`transcribe:StartTranscriptionJob` が始めるジョブは、セッションを閉じても止まりません。止めるには `bedrock:StopEvaluationJob` / `StopModelInvocationJob` / `StopAdvancedPromptOptimizationJob` が要ります（すべて付けています）。これらの Stop は Resource が `*` なので、このセッションが作っていないほかの人のジョブも止められます。止めても、発生済みの費用は戻りません。Transcribe には止める操作が無く（`DeleteTranscriptionJob` だけで、これは付けていません）、始めた文字起こしジョブはここからは止められません。Bedrock のジョブに渡せる範囲は「`DebugPassableBedrockServiceRoleArns` に列挙したロール × ここで許した Create の操作（`CreateEvaluationJob`、`CreateModelInvocationJob`）」で決まり、`DebugAdditionalPolicyArns` で足した権限や、将来足す Bedrock の操作も含めた、ロールの実効権限で決まります。評価ジョブとバッチ推論は、渡したサービスロールの権限で動くので、そのロール経由で、デバッグロールが直接読めないデータを読み、そのロールが許す出力先に書けます。デバッグロールの秘密値読み取りの Deny は、サービスロールには引き継がれません。列挙するロールは、そのジョブ専用の最小権限にして（入力・出力のプレフィックス、モデル、KMS を限定）、既存の広い権限のロールは列挙しないでください。信頼ポリシーには `aws:SourceAccount` に加え、対応していれば `aws:SourceArn` も使ってください（そのジョブ種別でキーが提供されるかは要確認）。`aws:SourceAccount` は混乱した代理への対策にすぎず、サービスロール自体の権限の広さは別に絞る必要があります。
- **止める・抑える操作は戻し忘れに注意してください。** `cloudwatch:DisableAlarmActions` や `events:DisableRule`、`autoscaling:SuspendProcesses` / `EnterStandby` は、戻し忘れると障害の見逃しや自己修復の停止につながります。`autoscaling:SetInstanceHealth` で Unhealthy にしたインスタンスは終了・置き換えされます。
- **Secrets Manager と SSM パラメーターストアの値は、API で直接は読めません（両ロール）。** 両ロールとも `ssm:GetParameter` / `GetParameters` / `GetParametersByPath` / `GetParameterHistory` と `secretsmanager:GetSecretValue` / `BatchGetSecretValue` を条件なしで Deny するので、AWS MCP を経由するかどうかに関係なく効きます。`ReadOnlyAccess`（v191）は `ssm:Get*` を含み（SecureString も `aws/ssm` キーならキーポリシー側で復号できます）、Deny が無いとセッションで SSM パラメーターを読めてしまいます。`ReadOnlyAccess` は `secretsmanager:GetSecretValue` と `kms:Decrypt` を含まず、インラインポリシーもどちらも付けません。明示 Deny は常に優先するので、`DebugAdditionalPolicyArns` で管理ポリシーを足しても、これらの取得は戻せません。
- **デバッグロール自身には S3 への書き込み権限を付けていません（`s3:PutObject` なし）。ジョブへの影響は次のとおりです（すべて未実測）。** これはデバッグロールだけの話で、渡すサービスロールの権限は制限しません（前の項目を参照）。評価ジョブ（`CreateEvaluationJob`）とバッチ推論（`CreateModelInvocationJob`）は、渡したサービスロールが S3 を読み書きするので、このロールに S3 の書き込みは要りません。ただし入力データを S3 に置く作業は、別の手段（ほかのロール）で行います。Advanced Prompt Optimization は呼び出し元の権限（Forward Access Session）で S3 とモデルを使います。AWS の文書（https://docs.aws.amazon.com/bedrock/latest/userguide/advanced-prompt-optimization-prereqs.html）に「using the permissions of your calling identity」とあり、呼び出し元に入力の読み取りと出力先の書き込みが要ると書かれています。そのため、このロールだけでは出力を書けず失敗する見込みです（実際の挙動は未実測）。`DebugAdditionalPolicyArns` で `s3:PutObject` を足す場合、追加の管理ポリシーにはインラインの MCP 条件が自動では付かないので、出力先のバケット・プレフィックスに限定し、`aws:CalledViaAWSMCP` の条件も自分で付けてください。実際に必要な権限は未実測で、出力の書き込み以外にも要る可能性があります。文字起こしのジョブ（`StartTranscriptionJob`）で `OutputBucketName` を指定した場合も同様の見込みです（未実測）。Amazon Transcribe のガイド（「Permissions required for IAM roles」）は、リクエストを出す IAM エンティティに出力バケットへの `s3:PutObject` が要ると説明していますが、どの身元が使われるかまでは書いていません。`OutputBucketName` を指定しなければ、結果はサービス管理のバケットに出るので、書き込み権限は要りません。
- **まだ実測していない項目（実環境で確かめていません）:** (1) Advanced Prompt Optimization と Transcribe が呼び出し元の権限（Forward Access Session）で行う下流の呼び出しに `aws:CalledViaAWSMCP` が付くか、(2) global 推論プロファイルの挙動、(3) `iam:PassRole` を伴うジョブの作成。
- **権限昇格の経路は、一部を塞いでいますが、すべてではありません（下のリモートシェルが残ります）。** `iam:PassRole` を `*` に付けると、任意のロールでタスクを動かせてしまうため、既定では付けず、`DebugPassableEcsTaskRoleArns`（ECS）と `DebugPassableBedrockServiceRoleArns`（Bedrock の評価ジョブ・バッチ推論）で明示したロールだけに限ります。また `lambda:UpdateFunctionConfiguration`（実行ロールや環境変数の差し替え）と `autoscaling:UpdateAutoScalingGroup`（起動テンプレートの差し替え）は付けていません。`glue:StartJobRun` と `batch:SubmitJob` も付けていません。引数やコマンド・環境変数を上書きして、ジョブのロールの権限で任意のコードを動かせるためです（`codebuild:StartBuild` と同じ理由です）。`codepipeline:StartPipelineExecution` も付けていません。`sourceRevisions` でソースのコミット・S3 オブジェクト・イメージを差し替えられ、`variables` で任意の値をパイプラインに渡せるためです（引数を上書きできる `codebuild:StartBuild` と同じ理由です。再実行は `RetryStageExecution` で行います）。`ssm:StartAutomationExecution` 用の `iam:PassRole` は付けないため、オートメーションは呼び出し元の権限の範囲でだけ動きます。
- **残るリスク:** `ssm:SendCommand` / `ssm:StartSession` / `ecs:ExecuteCommand` / EC2 Instance Connect は、対象のインスタンスやタスクに付いたロールの権限で動けます。権限の強いインスタンス・タスクが同じアカウントにあると、その権限を借りられます。本番ではタグ条件や SSM ドキュメントで対象を絞ってください。
- **「秘密値を読めない」わけではありません。** 上の 2 つの API 以外の経路は残ります: リモートシェル（デバッグロール。`ssm:SendCommand` / `StartSession`、`ecs:ExecuteCommand`、EC2 Instance Connect はインスタンスやタスクのロールの権限で動き、そのロールで秘密値を読めることがあります）、SSM のコマンドの実行結果（`ssm:GetCommandInvocation` / `ListCommandInvocations`）と Automation の実行結果、Lambda の環境変数と `lambda:GetFunction` で得るコードの取得 URL、ECS のタスク定義と CodeBuild プロジェクトの平文の環境変数、EC2 のユーザーデータ、CloudFormation のテンプレートと出力、AppConfig の設定内容、S3 のオブジェクト（`s3:GetObject`）、ログ、`rds-db:connect`（デバッグロール）。ECS の秘密の参照（`secrets` / `valueFrom`）や CodeBuild の `SECRETS_MANAGER` / `PARAMETER_STORE` 型の環境変数で見えるのは参照先だけで、値ではありません（平文の環境変数とは別です）。これらの多くは調査で日常的に使うため Deny していません。ここに秘密値があるなら、`AllowedSubjects` / `DebugAllowedSubjects` を絞るか、権限境界・SCP で独自に Deny してください。
- **`ReadOnlyAccess` のバージョンは固定されません。** AWS 管理ポリシーなので、AWS の更新で読める範囲が変わることがあります。上の Deny は値を取得する API を名指しで止めるので、その部分は更新の影響を受けません。
- **`ReadOnlyAccess` は MCP 経由に限定されません。** AWS 管理ポリシーには IAM 条件を付けられないため、セッションの認証情報で直接 API を呼んでも読み取り権限は有効です。`aws:CalledViaAWSMCP` で絞られるのは、デバッグロールのインラインポリシーの Allow だけです。
- 本番では `Resource` を特定の ARN・タグ・SSM ドキュメントに絞り、セッションログ（SSM Session Manager のログ、ECS Exec のログ、Lambda の CloudWatch Logs）を必ず有効にしてください。CloudTrail だけでは足りません。
- 利用者はロールごとに `AllowedSubjects`（読み取り専用）と `DebugAllowedSubjects`（デバッグ）で分けます。`DebugAllowedSubjects` は読み取り専用より狭くしてください。

### `mise.local.toml` の変数

固定の既定値は `mise.toml` にあります。アカウント固有の値は `mise.local.toml`（gitignore）に書きます（値はすべてプレースホルダーです）。

```toml
[env]
AWSBRIDGE_ISSUER = "https://awsbridge-oidc-mcp.example.com"             # OIDC issuer（自分のドメインの専用ホスト。パスなし）。MCP の接続先 awsbridge-mcp.example.com とは別
AWSBRIDGE_WRANGLER_ENV = "prod"                               # wrangler.jsonc の env.prod（Custom Domain）。既定は dev（workers.dev。試用向け）
AWSBRIDGE_ALLOWED_SUBJECTS = "user@example.com,*@example.org" # 読み取り専用ロールを引き受けられる利用者（カンマ区切り）
AWSBRIDGE_DEBUG_ALLOWED_SUBJECTS = "admin@example.com"       # デバッグロールを引き受けられる利用者（カンマ区切り）
# AWSBRIDGE_READONLY_ROLE_NAME = "FederatedAwsBridgeMcpViewer"        # 任意。ロール名（既定値）
# AWSBRIDGE_DEBUG_ROLE_NAME = "FederatedAwsBridgeMcpDebugger"          # 任意。ロール名（既定値）
# AWSBRIDGE_DEBUG_ADDITIONAL_POLICY_ARNS = "arn:aws:iam::<アカウントID>:policy/<名前>" # 任意。デバッグロールに追加する管理ポリシー（カンマ区切り）
# AWSBRIDGE_DEBUG_PASSABLE_ECS_TASK_ROLE_ARNS = "arn:aws:iam::<アカウントID>:role/<名前>"     # 任意。DebugPassableEcsTaskRoleArns
# AWSBRIDGE_DEBUG_PASSABLE_BEDROCK_SERVICE_ROLE_ARNS = "arn:aws:iam::<アカウントID>:role/<名前>" # 任意。DebugPassableBedrockServiceRoleArns
AWSBRIDGE_POC_SUBJECT = "user@example.com"                   # poc:sts の正常ケースで使う利用者（検証用）
AWSBRIDGE_ACCESS_TEAM_DOMAIN = "https://team.example.cloudflareaccess.com" # Access のチームドメイン
AWSBRIDGE_ACCESS_AUD = "<Access アプリケーションの AUD タグ>"   # このアプリケーションの AUD
```

`AWSBRIDGE_ALLOWED_SUBJECTS` と `AWSBRIDGE_DEBUG_ALLOWED_SUBJECTS` の書式（どちらも同じ）: 各要素は `user@example.com` または `*@example.com` の形です。ワイルドカードを使えるのはメールのローカル部だけで、ドメイン部（`*@*` や `*@*.com`）や `*` 単独は使えません（全員に許可してしまうため）。空要素や前後の空白もエラーです。email は小文字に正規化して照合します（Worker は Access JWT の email を小文字にして STS に渡し、`deploy:aws` もこれらを小文字にして CloudFormation に渡します）。`deploy:aws` は AWS を呼ぶ前にこれを検証し、CloudFormation テンプレートの `AllowedPattern` でも同じ検査をします。

`AWSBRIDGE_DEBUG_ADDITIONAL_POLICY_ARNS` で付ける管理ポリシーは、デバッグロールを引き受けた利用者が実行できる操作そのものになります。必要最小限の権限だけを付けてください（未設定なら何も付けません）。

上書きできる既定値（`scripts/` 側で補います。環境変数・`mise.local.toml`・下流の mise 設定ファイルで変更可）: `AWS_PROFILE`（`awsbridge`）、`AWSBRIDGE_AUDIENCE`（`awsbridge`）、`AWSBRIDGE_STACK_NAME`（`awsbridge`）、`AWSBRIDGE_KEY_FILE`（リポジトリルートの `.secrets/dev-signing-key.json`）、`AWSBRIDGE_NEXT_KEY_FILE` / `AWSBRIDGE_PREVIOUS_KEY_FILE`（鍵ローテーション用。既定は `AWSBRIDGE_KEY_FILE` の拡張子の前に `.next` / `.previous` を付けたもの）、`AWSBRIDGE_WRANGLER_CONFIG`（`wrangler.jsonc`）、`AWSBRIDGE_WRANGLER_ENV`（未設定なら `dev`。**空文字なら `--env` を付けない**）、`AWSBRIDGE_WRANGLER_DEPLOY_MODE`（未設定なら `versions`。明示の経路は `deploy`）。

### Worker の設定

secret（`mise run secrets` が登録）: `SIGNING_JWK`、`ADDITIONAL_PUBLIC_JWKS`（任意。署名鍵のローテーション用の追加の公開鍵。通常は `[]`）、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`。`secrets` は単独でも実行できます。`wrangler secret bulk` に標準入力で JSON を渡すので、値がコマンドライン引数に出ません。プロファイル一覧は secret にしません（Workers の環境変数は 1 つ 5 KB が上限で、270 プロファイルなら約 38 KB になるため）。バンドルした JSON モジュール（`awsbridge:profiles`。必須。「マルチアカウント」参照）で渡します。

var（任意。既定値を上書きするときだけ）: `ISSUER`（deploy 時に `--var` で設定）、`IDENTITY_CLAIM`（既定 `email`）、`ACCESS_MAX_TOKEN_AGE_SECONDS`、`STS_AUDIENCE`（既定 `awsbridge`）、`STS_REGION`（既定 `us-east-1`）、`STS_ENDPOINT`、`AWS_MCP_REGION`（既定 `us-east-1`）、`AWS_MCP_ENDPOINT`、`TARGET_AWS_REGION`（既定 `ap-northeast-1`）、`ALLOWED_ORIGINS`（カンマ区切りの完全一致オリジン。既定は空）。

`/mcp` は CSRF 対策として、`Origin` ヘッダーが付いたリクエスト（ブラウザ由来）を `ALLOWED_ORIGINS` に含まれない限り 403 `forbidden_origin` で拒否します。`Origin` が無い MCP クライアント・Portal のサーバー間通信は通ります。また POST は `Content-Type` が `application/json`（`; charset=utf-8` などのパラメーター可）のときだけ受け付け、それ以外（Content-Type 無しを含む）は 415 `unsupported_media_type` です。Access はブラウザの Cookie を検証して `Cf-Access-Jwt-Assertion` を差し込むため、認証だけでは CSRF を防げません。

`/mcp` のエラーは `{"error":"<code>"}` で返ります: `unauthorized`（401）、`forbidden`（403。ロールを引き受ける権限がない）、`upstream_auth_failed`（502。サーバー側の設定不整合）、`temporarily_unavailable`（503）、`server_misconfigured`（500）、`unknown_aws_profile` / `invalid_aws_profile` / `batch_not_supported`（400）。原因ごとの対応表は `docs/specs/architecture.md` の「エラーと HTTP ステータスの対応」を参照してください。

### マルチアカウント

複数の AWS アカウントを、MCP の `tools/call` の引数 `aws_profile` で切り替えられます。Worker は選ばれたアカウントのロールを AssumeRoleWithWebIdentity で直接引き受けます（チェーンしません）。誰がどのアカウントを使えるかは各アカウントの信頼ポリシー（`AllowedSubjects` / `DebugAllowedSubjects`）で決まり、許可外は 403 `forbidden` になります。

1. 対象アカウントごとに `AWS_PROFILE=<対象> mise run deploy:aws` を流し、出力 `ReadOnlyRoleArn` / `DebugRoleArn` を控える。
2. プロファイル一覧（必須）を JSON ファイルに書く。上流の開発用デプロイでは `cp config/profiles.example.json config/profiles.json` で作ります（gitignore。値はプレースホルダー）。一覧は環境変数ではなく、wrangler の `alias` で JSON モジュール `awsbridge:profiles` として Worker にバンドルされるので、プロファイル数に実質的な上限はありません（Workers の環境変数は 1 つ 5 KB が上限）。ファイルが無いとビルド（`wrangler deploy` / `wrangler dev`）が `Cannot find module` で失敗します。`profiles` は配列で書くのを推奨します。配列の順が `list_aws_profiles` の返す一覧の順になります（`default` は常に先頭）。

```json
{
  "default": "dev-readonly",
  "profiles": [
    { "name": "dev-readonly",  "roleArn": "arn:aws:iam::111111111111:role/FederatedAwsBridgeMcpViewer", "description": "開発（読み取り専用）" },
    { "name": "dev-debug",     "roleArn": "arn:aws:iam::111111111111:role/FederatedAwsBridgeMcpDebugger", "description": "開発（デバッグ）" },
    { "name": "prod-readonly", "roleArn": "arn:aws:iam::222222222222:role/FederatedAwsBridgeMcpViewer" },
    { "name": "prod-debug",    "roleArn": "arn:aws:iam::222222222222:role/FederatedAwsBridgeMcpDebugger" }
  ]
}
```

`profiles` はオブジェクト（`"profiles": { "dev-readonly": { "roleArn": "..." }, ... }`）でも書けます（従来の形式）。ただしオブジェクトのキーの順は、Worker に届くまでの経路で保たれないことがあります（原因は未特定。実環境で、`dev-readonly` → `dev-debug` と書いたのに Portal の enum が名前順になった例があります）。順を意図するなら配列で書いてください。配列形式の `name` は必須で、重複は 500 `server_misconfigured` です。

- プロファイル名: 英数字・`_`・`-` の 1〜32 文字（超えると 500 `server_misconfigured`）。数字だけの名前はオブジェクトの規則で数値順に先に並ぶので、順を意図するなら避けてください。
- `default`: 必須。`aws_profile` を省略したとき、および `tools/list` など `tools/call` 以外で使うプロファイル。
- `tools`: 任意。`aws_profile` の対象ツール（省略時は全ツール。通常は省略でよい）。名前は AWS MCP Server が返す実際のツール名（例: `aws___run_script`。`tools/list` で確認できる）で、存在しない名前を書くと `aws_profile` が効きません。対象外ツールに付いた `aws_profile` は無視して取り除きます。
- `tools/list` の応答には、対象ツールの `inputSchema.properties.aws_profile`（`{type: "string", description}`。`enum` は持たず、description にも既定値やプロファイル名は入れません）を注入し、あわせて `list_aws_profiles` ツールを追加します（`tools/list` のページングで 2 ページ目以降には追加しません）。クライアント（Claude など）は `list_aws_profiles` を呼んで、使えるプロファイルを実行時に取得します。このツールは認証後に Worker が自分で応答し、`{default, profiles: [{name, description?}]}` を返します（`roleArn` は含めません）。注入するスキーマはプロファイル一覧に依存しないので、プロファイルを追加するだけなら MCP Portal の再同期も claude.ai の再接続も要りません。再同期・再接続が要るのは、上流のツール構成が変わったとき、または awsbridge の更新で注入するスキーマが変わったときです（`enum` を外して `list_aws_profiles` を追加した更新を取り込む初回を含みます）。上流が既に `aws_profile` を持つツールは注入しません。応答を加工できないときは原文のまま返します。
- `aws_profile` は上流へ送る前に取り除きます。単一の `tools/call` では、一覧にない名前（`unknown_aws_profile`）も文字列以外（`invalid_aws_profile`）も、HTTP 200 の JSON-RPC 結果 `isError: true` で返します。本文にエラーコード・使えるプロファイル名・既定のプロファイルを含むので、クライアントは 1 回で直せます。JSON-RPC バッチのときは 400 `{"error": "<code>"}` です。
- JSON-RPC バッチは、対象ツールの `aws_profile` がすべて同じ（省略は `default`）ならそのロールで中継し、異なれば 400 `batch_not_supported`。
- 一覧が不正（形式エラー・重複・空など）なら 500 `server_misconfigured`（ログには `config: invalid profiles: <種別>` だけを出し、設定値は出しません）。未設定はビルドの失敗になります。
- STS の `RoleSessionName` は `gw-<利用者>-<プロファイル名>` です（CloudTrail で見分けられます）。

下流リポジトリは上流の `wrangler.jsonc` を編集せず、自分の `wrangler.<name>.jsonc` の `alias` で自前の JSON（例 `deploy/profiles.json`）に向けます（「下流リポジトリでの運用」参照）。詳細は `docs/specs/architecture.md` の「マルチアカウント（aws_profile）」を参照してください。

### チーム方式（`/t/<team>/mcp`。実物では未確認）

> **チーム方式は、実物の AWS と Cloudflare では確かめていません。** 確かめたのは手元のテスト（相手は擬似の実装）と静的な検査までです。本番に使う前に、dev のアカウントと dev の Worker で、引き受け・拒否・停止が想定どおりに動くことを確かめてください。コードの `未確認:` のコメントと、テンプレートの `UNVERIFIED` のコメントが、実物の動きに頼っている所です。

運用の手順（チームとメンバーの追加・除名、用途、停止）は、エージェント向けのスキル [`skills/awsbridge-teams/SKILL.md`](skills/awsbridge-teams/SKILL.md) にもまとめています（下流では `.claude/skills/awsbridge-teams` から指して使います）。

Cloudflare Access の身元と**チーム**から、AWS の短命の認証情報を 3 段で作り、AWS MCP へ中継する方式です。いまの email 方式（`/mcp`）は変わりません。Worker の `main` が `src/index.ts`（[`wrangler.jsonc`](wrangler.jsonc)）のままなら、チームの入口は存在しません。

| | email 方式 | チーム方式 |
|---|---|---|
| 入口 | `/mcp` | `/t/<team>/mcp`（`<team>` は `^[a-z0-9-]{1,16}$`） |
| Worker の入口のファイル | `src/index.ts` | `src/index-team.ts`（`/t/` のほかは `src/index.ts` と同じ処理） |
| AWS が信頼する issuer | Worker 自身 | Cloudflare（`https://oidc.cloudflare.com/accounts/<Cloudflare のアカウント ID>`） |
| AWS のテンプレート | [`infra/aws/awsbridge.yaml`](infra/aws/awsbridge.yaml) | [`infra/aws/awsbridge-team.yaml`](infra/aws/awsbridge-team.yaml)（別のスタック） |
| 使える利用者 | IAM の `AllowedSubjects` | チームごとの Access のポリシーの email の一覧 |
| `aws_profile` | 一覧（`config/profiles.json`）の名前 | `<アカウントの別名>_<用途>` |

```
MCP クライアント ─▶ MCP Portal ─▶ Access（チームごとのアプリ。パスは /t/<team>）
  ─▶ Worker: Access JWT とチームの AUD を照合 ─▶ 所属を確かめる（毎要求）
       ─▶ 1. 中継ロール        AssumeRoleWithWebIdentity（Cloudflare が署名した Worker のトークン）
       ─▶ 2. チーム用ロール    AssumeRole（SourceIdentity = email、セッションタグ awsbridge_team）
       ─▶ 3. 用途で絞った認証情報  sts:GetScopedCredentials
  ─▶ 3 の認証情報で SigV4 署名 ─▶ AWS MCP Server
```

- 利用者の認証情報（2 と 3）も中継ロールの認証情報（1）も Worker のメモリにだけ置き、クライアントには渡しません。
- **issuer のホスト（`ISSUER` のホスト）では、チームの入口は 403 になります。** issuer のホストは STS が読むために Access の外に開けてあるためです。`ISSUER` は、MCP クライアントが接続するホストと別のホストにします。workers.dev の 1 つのホストだけで issuer と接続先を兼ねる構成では、チーム方式は使えません。`ISSUER` が無いか読めなければ 500 です。

#### aws_profile と用途

- 形は `<アカウントの別名>_<用途>` です（例 `prod-app_readonly`、`prod-app_athena-query`）。別名と用途は、それぞれ `[a-z0-9-]` の 24 文字までです。
- 省略すると、チームの既定（`default`。必ず `_readonly`）を使います。無効な名前・割り当ての無い名前は、`list_aws_profiles` 以外のどのツールでも拒否し、既定には落としません。`list_aws_profiles` は `aws_profile` を見ずに一覧を返します（アカウント ID と ARN は含めません）。
- `readonly` は固定で、チーム用ロール readonly（`ReadOnlyAccess`）を使います。ほかの用途は `config/teams/profiles/<用途>.json` で定義し、poweruser のロール（`PowerUserAccess`）の認証情報を、その用途のセッションポリシーで絞ります。見本は [`config/teams.example/profiles/`](config/teams.example/profiles/) の 5 つです。
- どちらのロールにも、テンプレートの明示の Deny が付きます（AWS MCP を通らない呼び出し、awsbridge 自身の IAM とスタックの変更、ロールの連鎖、身元を増やす操作、秘密値の読み書き、取り消せない購入、KMS の鍵の破壊など）。Deny は下限であって境界ではありません。poweruser は、書き換えられる計算資源を通して、既存のロールの権限に届きます。
- 流量制御は、アカウントの別名ごとです（既定は毎秒 5 件、同時 40、チームごとに 30、利用者ごとに 10。`accounts.json` の `limits` で変えます）。超えると 429 と `Retry-After` を返します。`/mcp` は通しません。同じアカウントを両方の方式で使うと、合計が AWS MCP の上限に近づきます。

#### Worker の設定（下流リポジトリ）

1 つの Worker が `/mcp` と `/t/<team>/mcp` の両方を持てます。下流の `wrangler.<name>.jsonc` を次の形にします（上流の見本は [`wrangler.team.jsonc`](wrangler.team.jsonc)）。

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "awsbridge-mcp",
  "main": "src/index-team.ts",
  "compatibility_date": "2026-07-21",
  "compatibility_flags": ["nodejs_compat", "enable_request_signal"],
  "observability": { "enabled": true },
  "workers_dev": false,
  "preview_urls": false,
  "routes": [
    { "pattern": "awsbridge-mcp.example.com", "custom_domain": true },
    { "pattern": "awsbridge-oidc-mcp.example.com", "custom_domain": true }
  ],
  "alias": {
    "awsbridge:profiles": "./deploy/profiles.json",
    "awsbridge:teams": "./config/teams.generated.json"
  },
  "migrations": [{ "tag": "teams-v1", "new_sqlite_classes": ["TeamMembership", "AccountLimit"] }],
  "oidc_tokens": [
    { "binding": "RELAY_TOKEN_READONLY", "audience": "awsbridge-relay-readonly", "alg": "ES256" },
    { "binding": "RELAY_TOKEN_POWERUSER", "audience": "awsbridge-relay-poweruser", "alg": "ES256" }
  ],
  "durable_objects": {
    "bindings": [
      { "name": "TEAM_MEMBERSHIP", "class_name": "TeamMembership" },
      { "name": "ACCOUNT_LIMIT", "class_name": "AccountLimit" }
    ]
  }
}
```

- `enable_request_signal` が無いと、クライアントが切断しても流量制御の枠が期限（300 秒）まで残ります。付けていても、切断を検知できない場合は同じです（実物では未確認）。
- `oidc_tokens` と `durable_objects` は、名前つきの環境（`env.<name>`）に**引き継がれません**。環境を使うなら、環境ごとに書きます。`alias` は一番上に書きます。
- **poweruser の用途をどのチームにも与えていない間は、`RELAY_TOKEN_POWERUSER` を書きません。** 余分なバインディングは `teams:check` が FAIL にします。与えるときに足します。
- `/mcp` を使わない Worker は、`awsbridge:profiles` に中身が `{}` の JSON を指せます。
- 同じ Worker で `/mcp` も使うなら、その Worker の secret（`mise run secrets`）は引き続き要ります。
- **この形の Worker は `mise run teams:deploy` で配ります。** `mise run deploy:worker` は、チーム用の設定（`alias` に `awsbridge:teams` がある）では、配らずに終了コード 2 で止まります。
- **どの設定ファイルを使うかを、下流の mise の設定で必ず指定します。** 指定しないと、`teams:check` と `teams:deploy` は上流の見本 `wrangler.team.jsonc` を使います。名前つきの環境を書かない上の形では、`AWSBRIDGE_WRANGLER_ENV` を空文字にします（未設定だと `dev`）。`AWSBRIDGE_ISSUER` は issuer のホストの URL です。
  ```toml
  [env]
  AWSBRIDGE_WRANGLER_CONFIG = "wrangler.awsbridge-mcp.jsonc"
  AWSBRIDGE_WRANGLER_ENV = ""
  AWSBRIDGE_ISSUER = "https://awsbridge-oidc-mcp.example.com"
  ```

#### 設定ファイル

下流リポジトリの `config/teams/` に置きます。[`config/teams.example/`](config/teams.example/) を写して始めます。上流の `.gitignore` は `config/teams/` を除いているので、private の下流で版を管理するなら `git add -f config/teams` で追加します。

| ファイル | 中身 |
|---|---|
| `teams.json` | チーム ごとの Access の対応（`accountId`・`appId`・`aud`・`policyId`）、`default`、`grants`（アカウントの別名 → 用途の一覧）、退役したチーム ID（`retiredTeamIds`）。メンバーの email は書きません（正本は Access のポリシー） |
| `accounts.json` | アカウントの別名ごとの `accountId`、`accountRole`（`member` のほかは poweruser を置けません）、`enablePowerUser`、`targetRegion`、`limits`、用途に入れる値（`values`） |
| `relay.json` | 全アカウント共通の値。Cloudflare のアカウント ID、Worker の ID、aud、ロールのパスと名前、`SourceIdentity` の許可パターン。テンプレートのパラメーターと同じ値にします |
| `profiles/<用途>.json` | 用途の定義（`description`・`durationSeconds`（1〜600 秒）・`flags`・`accountValues`・`policy`） |
| `params/<別名>.json` | アカウントごとのテンプレートのパラメーター（`aws cloudformation` の `--parameters file://` の形） |

`mise run teams:build` が検証して `config/teams.generated.json`（gitignore）を作り、Worker はそれを取り込みます。

#### 導入の順

テンプレートは Worker の ID を必要とするので、Worker が先です。

1. **チームの無い設定で Worker を配り、Worker の ID を得ます。** `teams.json` を `{ "teams": {}, "retiredTeamIds": [] }` にし、`relay.json` の `workerId` は仮の値（例 `pending`）、wrangler の設定は `RELAY_TOKEN_POWERUSER` を外した形にします。Durable Object を足す最初の配置は、`deploy` の経路でしか通りません。`AWSBRIDGE_ISSUER` を設定して、次を流します。出力の `Subject: worker:<WORKER_ID>` が Worker の ID です（[Cloudflare の文書](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-identity/#find-your-account-id-and-worker-id)）。
   ```
   AWSBRIDGE_WRANGLER_DEPLOY_MODE=deploy mise run teams:deploy
   ```
2. **アカウントごとにテンプレートを流します**（下の「AWS 側」）。`McpWorkerId` は手順 1 の ID（`worker:` を除く）です。許可するチームの ID は空にできないので、先にチーム ID を決めます。`relay.json` の `workerId` も本物にします。
3. **チームごとの Access のアプリとポリシーを作ります**（[`infra/cloudflare/`](infra/cloudflare/README.md) の `teams` の例）。アプリのパスは `<接続先のホスト>/t/<team>/*`、ポリシーは Allow で、include が email の一覧だけ（exclude・require なし）にします。このポリシーはほかのアプリと共有しないでください。MCP Portal 用の `type = "mcp"` のアプリには、同じメンバーの別のポリシーを付けます（Terraform の例は 1 つの一覧から 2 つを作ります。Terraform の外で手で直すと、2 つがずれます）。ほかの形があると、そのチームは全員が拒否されます（500）。
4. **所属の読み取り用の API トークンを登録します**（下の「所属の読み取り用のトークン」）。`ACCESS_TEAM_DOMAIN` も要ります。
   ```
   mise run teams:secret
   ```
5. **`teams.json` を書き、配ります。** poweruser の用途を与えるなら、wrangler の設定に `RELAY_TOKEN_POWERUSER` を足します。
   ```
   mise run teams:deploy
   ```
   そのあと、dev で、読み取りの呼び出し、チーム外の利用者の拒否、別のチームの入口の拒否、issuer のホストの `/t/<team>/mcp` が 403 になること、停止と復旧を確かめます。

#### 検査と配置

- `mise run teams:check`: 設定・生成物・wrangler の設定・テンプレートを突き合わせる静的な検査です。AWS と Cloudflare は呼びません。終了コードは 0 = FAIL なし、1 = FAIL あり、2 = 入力が無いか読めないなど。オプションは `--dir`・`--wrangler`・`--template`・`--params`・`--snapshot`・`--json` です（タスクの引数は `--` の後に書きます）。
- **`config/teams/params/` を置かないと、PassRole の ARN（S6）と許可チーム（S7）の突き合わせは行いません**（WARN が出るだけで、終了コードは 0 です）。テンプレートの許可チームが割り当てと違っても、気づけません。
- **実際の状態を見る（実物では未確認）**: `mise run teams:collect` が、IAM・CloudFormation（`--aws`。アカウントが複数あるときは、全部の別名に `--profile <別名>=<AWS CLI のプロファイル>`。CloudFormation は指定したリージョンしか読まないので、スタックのあるリージョンを `--region <リージョン>` で渡します。email 方式のスタックが別のリージョンなら、それも足します）、Access のアプリとポリシー（`--access`）、配置済みの Worker（`--worker`）を読み取りだけで集め、`.teams-snapshot/` に保存します。`--access` と `--worker` は、読み取り権限の API トークンを環境変数 `CLOUDFLARE_API_TOKEN` で渡します。続けて `mise run teams:check -- --snapshot .teams-snapshot` で突き合わせます。**保存物には email とアカウント ID が入ります**（`.teams-snapshot/` は gitignore 済み。共有や添付をしないでください）。
  ```
  mise run teams:collect -- --aws --profile prod-app=<プロファイル> --profile stg-web=<プロファイル> --region <リージョン> --access --worker
  mise run teams:check -- --snapshot .teams-snapshot
  ```
- `mise run teams:diff -- --base <変更前の config/teams>` は、権限の増減を Markdown の表で出します（レビューの材料。「増」があっても終了コードは 0）。
- `mise run teams:deploy` は、`teams:build` → `teams:check` が両方成功した場合だけ配ります。下流が自分のタスクやCI で配るときも、**ビルドと静的な検査を必ず先に通し、失敗したら配らない**順にしてください。
- 2 回目以降の配置が既定の `versions` の経路で通るかは、確かめていません。失敗するときは `AWSBRIDGE_WRANGLER_DEPLOY_MODE=deploy` を指定します。

#### AWS 側（対象アカウントごと）

[`infra/aws/awsbridge-team.yaml`](infra/aws/awsbridge-team.yaml) を、アカウントごとに 1 スタックで流します。IAM の OIDC プロバイダー（Cloudflare の issuer）、中継ロール（`awsbridge-relay`）、チーム用ロール（`awsbridge-team-readonly`、任意で `awsbridge-team-poweruser`）ができます。

- **ロールは、使う側が自分のリポジトリで管理して構いません。** テンプレートを写して直す、自分の IaC で同じものを作る、のどちらでもよいです。中継ロールの信頼と Deny、チーム用ロールの信頼の条件、明示の Deny は変えないでください。変えた場合、`teams:check` の `--template` でその写しを検査できます。
- email 方式とは**別のスタック**です。同じアカウントに両方を置くときは `EmailStackExists=true` にして `EmailStackName`・`EmailReadOnlyRoleName`・`EmailDebugRoleName`・`EmailIssuerHost` を渡します（チーム用ロールが email 方式のロール・プロバイダー・スタックを書き換えられないようにするため）。無ければ `false` にして 4 つは空にします。`EmailStackExists` に既定はありません。
- 同じ AWS アカウントで、同じ Cloudflare の issuer を別の用途に使わないでください。このスタックがプロバイダーを持ち、全停止では削除します。
- poweruser は、Organizations の管理アカウント、StackSets の委任された管理者のアカウント、StackSet の管理アカウントでは有効にしないでください（テンプレートは確かめられません）。
- **PassRole の一覧（`PowerUserPassableEcsTaskRoleArns`・`PowerUserPassableBedrockServiceRoleArns`）は、それぞれ 5 件・840 文字までです。** ロール 1 つのインラインポリシーの上限（10,240 文字）に、停止と失効のポリシーが必ず入る余地を残すためです。配れたスタックは必ず停止できる、という関係を保つための上限なので、引き上げないでください。用途の PassRole の ARN は、この一覧の中にある必要があります。

パラメーターは `config/teams/params/<別名>.json` に書きます（値は例。見本の設定の `stg-web` に当たる形）。

```json
[
  { "ParameterKey": "CloudflareAccountId", "ParameterValue": "0123456789abcdef0123456789abcdef" },
  { "ParameterKey": "McpWorkerId", "ParameterValue": "example-mcp-worker-id" },
  { "ParameterKey": "ReadOnlyAudience", "ParameterValue": "awsbridge-relay-readonly" },
  { "ParameterKey": "AllowedSourceIdentities", "ParameterValue": "*@example.com" },
  { "ParameterKey": "ReadOnlyAllowedTeams", "ParameterValue": "team-a,team-b" },
  { "ParameterKey": "EmailStackExists", "ParameterValue": "false" }
]
```

poweruser を置くアカウントでは、`EnablePowerUser=true`、`PowerUserAudience`、`PowerUserAllowedTeams` を足します。

```
aws cloudformation create-stack --stack-name awsbridge-team \
  --template-body file://infra/aws/awsbridge-team.yaml \
  --parameters file://config/teams/params/<別名>.json \
  --capabilities CAPABILITY_NAMED_IAM
```

2 回目以降は `update-stack` にします。パラメーターのファイルに書いていないパラメーターは**既定値に戻る**ので、変えたい値だけでなく、必要な値をすべてファイルに書きます（停止中の注意は「止め方」）。

#### 所属の読み取り用のトークン

所属は、Worker が Cloudflare の API で Access のポリシーを読んで確かめます。そのための API トークンは、**読み取りだけの権限**（`Access: Apps and Policies Read` か `Access: Policies Read`）で、対象のアカウントに限って、下流の利用者が作って登録します（`mise run teams:secret ACCESS_POLICY_READ_TOKEN`。値はファイルにも引数にも書きません）。CI や人のトークンと共有しないでください。

- トークンが無い、権限が無い、確認できないときは拒否します（所属の確認を飛ばして通しません）。
- 読み直しは、前回から 5 分を過ぎた次の要求のときです。失敗したら 30 秒の間隔で試し直し、成功していた値は、成功から 30 分まで使います。ただし、API がトークンを拒否した（401・403）か、ポリシーが無いと答えた（404）ときは、前の値も使いません。

#### 外した人を止める

1. チームの Access のポリシーから email を外します（Terraform で管理しているなら、そちらを直して反映します。手で直すなら、MCP Portal 用のポリシーも直さないと 2 つがずれます）。
2. **email 方式の許可からも外します。** 残っていると、`/mcp` から入り続けられます。`/mcp` の Access のポリシーと、`AWSBRIDGE_ALLOWED_SUBJECTS`・`AWSBRIDGE_DEBUG_ALLOWED_SUBJECTS`（アカウントごとに `mise run deploy:aws`）の両方を見てください。`*@example.com` のようなパターンは、1 人だけを外せないので、列挙に直すか Access 側で外します。
3. Worker への反映は、次の読み直しからです（通常は最長 5 分。Cloudflare の API が失敗し続けると最長 30 分）。API への反映の速さは、実物では確かめていません。
4. poweruser を使えた人なら、残したもの（ジョブ・スケジュール・共有・ポリシーの書き換え）が無いかを CloudTrail で確かめます（`SourceIdentity` が email です）。外しても、作られたものは止まりません。

`teams.json` の `emailOverlapAccepted`（理由つき）は、email 方式から移している間だけ、そのチームのメンバーが email 方式の許可と重なることを認める宣言です。移し終えたら消してください。

#### 用途を足す・変える

| 変えること | 直す所 |
|---|---|
| 用途を足す・中身を変える（割り当て済みのアカウントと種類の範囲） | `profiles/<用途>.json`、`teams.json` の `grants`、`accounts.json` の `values` → `mise run teams:deploy`（Worker の設定だけで済みます） |
| 新しいチーム・アカウントの組を許す | 上に加えて、そのアカウントの `ReadOnlyAllowedTeams`・`PowerUserAllowedTeams`（先にスタックを更新） |
| アカウントに poweruser を置く | `accounts.json` の `enablePowerUser`、テンプレートの `EnablePowerUser`・`PowerUserAudience`・`PowerUserAllowedTeams`、wrangler の `RELAY_TOKEN_POWERUSER` |
| ロールの上限を超える操作（PassRole の ARN を足す、など） | テンプレート側（`PowerUserPassable*Arns` など）の変更が要ります |

用途の定義には、明示の Deny にある Action、`sts:`、`iam:PassRole` のほかの IAM の書き込み、`*` を含む Action は書けません（ビルドが失敗します）。権限が増える変更は、人がレビューしてください。外すときは Worker を先に、足すときは AWS を先に配ります。チームを消すときは、ID を `retiredTeamIds` に入れて使い回さないようにします。

#### 止め方

疑いがあるときの手段は次のとおりです。**どれも実物では確かめていません。** また、どれも email 方式のロールには届きません。

- **迷ったら全停止**: 全アカウントのスタックで `RelayStop=chain` と `RevokeIssuedBefore`（UTC の `YYYY-MM-DDThh:mm:ssZ`。今より前の時刻）を設定します。一括で配る道具はまだ無く、アカウントごとの更新になります。
- **Worker を消す**: 新しい認証情報の発行が止まります。発行済みの認証情報は最長 15 分残ります。同じ Worker が持つ `/mcp` も止まります。Worker を作り直すと ID が変わるので、テンプレートの `McpWorkerId` を更新するまで使えません。
- **`RelayStop`**: `readonly`・`poweruser` はその種類のチーム用ロールだけに全拒否を付けます。`chain` は中継ロールとすべてのチーム用ロールに全拒否を付け、OIDC プロバイダーを消します。**このスタックの外のロールには届きません。** IAM の改変や、知らないロールの疑いがあるときは `chain` を使います。
- **`RevokeIssuedBefore`**: その時刻より前に発行したセッションを、すべての種類で拒否します。
- **停止のときは、停止のパラメーターだけを変えます**（種類の停止は `RelayStop` だけ）。ほかの更新を混ぜると、失敗したときに全拒否ごと巻き戻ります。いまのテンプレートを使う更新（コンソールの既存のテンプレートを使う更新、CLI の `update-stack --use-previous-template`）で、ほかのパラメーターは前の値を使います（CLI では、変えないパラメーターすべてに `UsePreviousValue=true` を付けます。付けないと既定値に戻ります）。
- 止めたらすぐ、`config/teams/params/<別名>.json` にも同じ `RelayStop` と `RevokeIssuedBefore` を書きます（止めるのが先、ファイルは後）。書かないままファイルで更新すると、既定に戻って停止が解けます。`teams:check -- --snapshot` は、ファイルの値と実際の値の違いを FAIL にし、更新が巻き戻っているとき（`UPDATE_ROLLBACK_COMPLETE`）は WARN を出します。
- 復旧は、スタックとファイルの両方で `RelayStop` だけを `none` に戻します。`RevokeIssuedBefore` はすぐに消さないでください（失効させたセッションが、期限まで戻ります）。残していても、その時刻より後のセッションは通る想定です（実物では未確認）。

## 鍵の差し替え

MCP の Worker の署名鍵は、間隔を決めて差し替えます。

### 署名鍵のローテーション（MCP の中継）

MCP の Worker の署名鍵（secret `SIGNING_JWK`）を、止めずに入れ替える手順です。STS は JWKS をキャッシュするので、単純に差し替えると切り替え直後に検証が失敗します。そこで、新しい鍵の公開鍵を先に JWKS（`/.well-known/jwks.json`）へ載せ、STS が取り込んでから署名を切り替えます。

```
mise run key:prepare    # 1. 次の鍵を生成（AWSBRIDGE_NEXT_KEY_FILE。既にあれば中止）
mise run secrets        #    次の鍵の公開鍵を JWKS に載せる（署名は現行の鍵のまま）
# ── 最低 1 時間（安全側に 24 時間）待つ: STS の JWKS キャッシュが切れるまで ──
mise run key:activate   # 2. 現行 → PREVIOUS、NEXT → 現行
mise run secrets        #    署名を新しい鍵に切り替える（JWKS には前の鍵の公開鍵も残る）
# ── JWT の有効期限（5 分）以上待つ ──
mise run key:retire     # 3. 前の鍵（PREVIOUS）を削除
mise run secrets        #    古い公開鍵を JWKS から外す
```

- STS の JWKS キャッシュの長さは公開されていないため、待ち時間は目安です。1 回目の待ちは最低 1 時間、確実にするなら 24 時間。2 回目の待ちは JWT の有効期限（5 分）以上で、`/.well-known/jwks.json` の `cache-control: max-age=300` も考慮して余裕を見てください。
- `mise run secrets` は、`AWSBRIDGE_NEXT_KEY_FILE` / `AWSBRIDGE_PREVIOUS_KEY_FILE`（既定は `AWSBRIDGE_KEY_FILE` の拡張子の前に `.next` / `.previous` を付けたもの）のファイルがあれば、その**公開鍵だけ**を secret `ADDITIONAL_PUBLIC_JWKS` に登録します（秘密成分は secret に入れません）。どちらも無ければ空配列 `[]` を登録し、前回の追加鍵を消します。署名は常に `SIGNING_JWK`（現行の鍵）だけで行います。
- 鍵ファイルは 0600 で作り、上書きしません。各タスクは操作の前に存在を確認し、条件に合わなければ何も動かさず中止します（`key:prepare`: NEXT が既にある、`key:activate`: NEXT が無い・PREVIOUS が既にある）。`key:retire` は PREVIOUS が無ければ何もしません。
- `ADDITIONAL_PUBLIC_JWKS` の**要素**が不正（短い鍵・壊れた base64url・RSA 以外など）なら、Worker はその要素だけを捨てて `jwks: invalid additional key skipped (index=<n>)` を warn で出し、署名鍵の公開鍵と正しい追加鍵は返します（JWKS 全体は止まりません）。JSON として壊れている・配列でない場合も、追加鍵なしで 200 を返します。`SIGNING_JWK` が不正なときだけ 500 `server_misconfigured` です。なお捨てられた鍵で署名しても STS は検証できないので、`mise run secrets` は next / previous の鍵ファイルを同じ検証にかけ、通らなければ登録せずに止まります。
- 仕組みの詳細は `docs/specs/architecture.md` の「署名鍵のローテーション」を参照してください。

## MCP の中継の既存のデプロイの移行

この節は、古い版の awsbridge でデプロイした MCP の中継にだけ当てはまります。

### 既存デプロイからの移行（`AWS_PROFILES` の廃止）

以前は `AWS_PROFILES` を vars または secret（`mise.local.toml` の `AWSBRIDGE_PROFILES`）で渡していました。これは廃止したので、次の手順で移します。

```
# 上流の開発用デプロイ: mise.local.toml の AWSBRIDGE_PROFILES（JSON 文字列）の中身を config/profiles.json に書く
cp config/profiles.example.json config/profiles.json   # 中身を自分の一覧に置き換える。mise.local.toml の AWSBRIDGE_PROFILES は削除
# 下流リポジトリ: wrangler.<name>.jsonc の vars.AWS_PROFILES を deploy/profiles.json に移し、vars を消して alias を足す
mise run deploy:worker
# 不要になった Worker secret を消す（secret で持っていた場合のみ。--config / --env は使っていた設定に合わせる）
bash scripts/wrangler.sh secret delete AWS_PROFILES
```

`AWS_PROFILES` の vars / secret が残っていても Worker は読みません（無視されます）。ただし secret は Worker に残り続けるので、`secret delete` で消してください。

### 移行（既定のロール名の変更とデバッグロールの縮小）

既定のロール名を `FederatedMcpReadOnly` → `FederatedAwsBridgeMcpViewer`、`FederatedMcpDebug` → `FederatedAwsBridgeMcpDebugger` に変えました。短い期間だけ既定が `FederatedMcpViewer` / `FederatedMcpDebugger` だったことがあり、そのスタックでも同じ移行になります（パラメーター名 `ReadOnlyRoleName` / `DebugRoleName`、出力 `ReadOnlyRoleArn` / `DebugRoleArn`、環境変数 `AWSBRIDGE_READONLY_ROLE_NAME` / `AWSBRIDGE_DEBUG_ROLE_NAME` は変わりません）。

- **旧名が保たれるのは、既存スタックを `scripts/deploy-aws.sh` で更新し、名前を指定しない場合だけです。** `scripts/deploy-aws.sh`（`mise run deploy:aws`）は `aws cloudformation deploy` を使い、ロール名は環境変数を設定したときだけ渡します。既存スタックでは、渡さないパラメーターにスタックの既存の値が使われます。次の場合はロールが置き換えられ、`roleArn` と一意 ID が変わります: (1) `AWSBRIDGE_READONLY_ROLE_NAME` / `AWSBRIDGE_DEBUG_ROLE_NAME` で新しい名前を指定した（新しい名前に移るときはこれ）。(2) それ以外のやり方でテンプレートを流した（マネジメントコンソール、`UsePreviousValue` を付けない `create-change-set` / `update-stack`、StackSets など。指定しないパラメーターにテンプレートの既定値、つまり新しい名前が使われることがあります）。(3) スタックを削除して作り直した。
- **移行の前に、変更を下見してください。** `scripts/deploy-aws.sh` と同じ引数に `--no-execute-changeset` を付けて `aws cloudformation deploy` を実行し、`aws cloudformation describe-change-set --stack-name <スタック> --change-set-name <名前> --query 'Changes[].ResourceChange.[LogicalResourceId,Action,Replacement]'` で、`ReadOnlyRole` / `DebugRole` に `Replacement: True` が出ないか確かめます。変更セットは実行しなければ何も変わりません。確かめたら `aws cloudformation delete-change-set` で削除してください。
- **移行の前に、旧ロールの ARN を参照しているものを確かめてください:** KMS のキーポリシー、S3 のバケットポリシー、SCP、ほかのロールの信頼ポリシーなど。旧 ARN を書いたポリシーは新しいロールには当たりません。リソースポリシーの `Principal` に書いたロールは一意 ID で保存されるので、置き換えのあとは同じ名前のロールでも信頼は戻りません。これらのポリシーを直してください。
- **OIDC プロバイダーの削除や信頼ポリシーの変更では、発行済みの STS 認証情報は失効しません。** 旧ロールのセッションは有効期限まで残ります（Worker が求める長さは 900 秒。上限はロールの `MaxSessionDuration`、既定 3600 秒）。すぐに止めたいなら、削除の前に旧ロールでセッションの失効（IAM の「アクティブなセッションを取り消す」）をかけてください。
- **削除の完了は CloudFormation の結果だけでなく、IAM の実体で確かめてください。** スタックを削除したら、対象のアカウントすべてで、ロールと OIDC プロバイダーが実際に消えたことを確かめます。
- **デバッグロールで秘密値を API で読めなくなりました。** `SecretRead`（`secretsmanager:GetSecretValue`、`ssm:GetParameter*`）と `SecretDecrypt`（`kms:Decrypt`）を削除し、両ロールでこれらの取得を条件なしで Deny します。これは非互換の変更で、`DebugAdditionalPolicyArns` で追加ポリシーを付けても戻せません（明示 Deny が優先します）。ロール名を変えるかどうかに関係なく、スタックを更新すると効きます。

#### 同じスタックで改名する（切り替えの間 MCP は失敗する）

1. 新しい名前でスタックを更新する: `AWSBRIDGE_READONLY_ROLE_NAME=FederatedAwsBridgeMcpViewer AWSBRIDGE_DEBUG_ROLE_NAME=FederatedAwsBridgeMcpDebugger AWS_PROFILE=<対象> mise run deploy:aws`。新しい出力 `ReadOnlyRoleArn` / `DebugRoleArn` を控える
2. プロファイル一覧（`config/profiles.json`、下流なら `deploy/profiles.json`）の `roleArn` を更新する
3. Worker をデプロイする: `mise run deploy:worker`
4. 両ロールで確かめる（読み取り専用とデバッグのプロファイルでそれぞれツールを呼ぶ）

手順 1 から手順 3 が終わるまで、MCP の呼び出しは失敗します（プロファイル一覧が、もう無い旧 ARN を指しているため）。

#### 別スタックで並行稼働する（issuer の URL も変える場合）

issuer の URL（issuer のホスト）も変えるなら、新しいスタックを旧スタックと並べて動かし、停止時間をほぼ無くして切り替えられます。issuer の URL（`AWSBRIDGE_ISSUER`）・スタック名（`AWSBRIDGE_STACK_NAME`）・ロール名（`AWSBRIDGE_READONLY_ROLE_NAME` / `AWSBRIDGE_DEBUG_ROLE_NAME`）の 3 つをすべて旧と違う値にしてください。IAM の OIDC プロバイダーは URL ごとに 1 つで、ロール名はアカウント内で一意なので、どれかが同じだと並行できません。上流のコードの変更は要りません（どれもパラメーター化済みです）。

始める前に決めること:

- **旧スタックの削除は移行の一部です。期限を決めてください。** 旧スタックを削除するまで旧デバッグロールは `SecretRead` を持ったまま残るので、それまでは「秘密値を API で直接読めなくする」が効いていません。
- **署名鍵を新旧で同じにするか分けるか。** 同じにすると、鍵が漏れたとき旧スタックを削除するまで旧ロール（秘密値を読める旧デバッグロールを含む）にも届くので、上の期限が特に重要です。分けるなら、`AWSBRIDGE_KEY_FILE` を新しいファイルに向けて `mise run keygen` で新しい鍵を作ります。鍵を更新する機会になります（既存の手順は「署名鍵のローテーション（MCP の中継）」を参照）。
- **URL が変わると、Cloudflare Access のアプリ（AUD）と MCP クライアントの接続先も変わります。** 新しい接続先のホストを Access のアプリで守り、新しい issuer のホストでは `/.well-known/*` を公開のままにし（「ホストを決める」と `infra/cloudflare` を参照）、新しい Worker の `ACCESS_AUD`（`AWSBRIDGE_ACCESS_AUD`）を新しいアプリの AUD にしてください。Worker は `ACCESS_AUD` で Access の JWT を自分でも検証するので、Access を通らずに届いた要求（issuer のホスト・別のホスト・Preview URL）は 401 になります。新しいホストでもこれを確かめてください（例: issuer のホストの `/mcp` が 401 になる）。workers.dev の URL と Preview URL は閉じたままにします（独自ドメインの形と同じく `workers_dev` と `preview_urls` を `false` にする）。

手順（Worker が先です。初回と同じく、IAM は OIDC プロバイダーを作るときに issuer の `/.well-known/openid-configuration` を読みます）:

1. 新しい URL で応答する別名の Worker を、`ISSUER` = 新しい URL でデプロイする（例: `AWSBRIDGE_WRANGLER_CONFIG` / `AWSBRIDGE_WRANGLER_ENV` で別の wrangler 設定を使い、`AWSBRIDGE_ISSUER` を新しい URL にする。`mise run deploy:worker` は `ISSUER` の指定とプロファイル一覧のバンドルを同じデプロイで行う。新しい Worker なので明示の経路 `AWSBRIDGE_WRANGLER_DEPLOY_MODE=deploy` が要る）。STS は issuer の URL からディスカバリーと JWKS を取りに来て、ディスカバリーの issuer は Worker の `ISSUER` です。Worker は `ISSUER` を 1 つしか持たないので、旧 Worker は新しい issuer を出せません。並行稼働にはこの別名の Worker が要ります。この時点のプロファイル一覧は、初回と同じくダミーでかまいません
2. 新しい `AWSBRIDGE_ISSUER`・`AWSBRIDGE_STACK_NAME`・ロール名を設定して、`mise run deploy:aws` で新しいスタックを作る。対象のアカウントすべてで行う
3. 新しい Worker のプロファイル一覧に新しい `roleArn` を書き、もう一度デプロイする
4. クライアントを切り替える前に、新しいロールを 1 回引き受けられることを確かめる: `AWSBRIDGE_ISSUER=<新しい URL> AWSBRIDGE_STACK_NAME=<新スタック> AWS_PROFILE=<対象> mise run poc:sts`（`AWSBRIDGE_KEY_FILE` の鍵で JWT に署名する。新しい URL の Worker と同じ鍵にする。デバッグロールは `--role-arn <DebugRoleArn>` を渡す）
5. MCP クライアントの接続先を新しい接続先の URL（`https://<接続先のホスト>/mcp`。「ホストを決める」のようにホストを分けると、issuer の URL とは別）に変える。接続先の URL と Access のアプリが新しくなるので、クライアント側の再設定と再認可が要ります
6. 両ロールで確かめる
7. 期限までに、すべてのアカウントで旧スタックを削除する（`AWSBRIDGE_STACK_NAME=<旧スタック> AWS_PROFILE=<対象> mise run destroy:aws`）。旧の OIDC プロバイダーとロールが消えます。すべてのアカウントで、IAM 上で消えたことを確かめる
8. すべてのアカウントで旧の OIDC プロバイダーが消えてから、旧 Worker を片付け、旧の issuer のホスト名（ドメイン、または workers.dev のサブドメイン）を手放す。逆の順にすると、手放したホスト名を第三者が取ったとき、残ったプロバイダーがそれを発行者として信頼してしまいます

この方法なら、切り替える前に旧と新を並べて確かめられます。別名の Worker を使わない場合は並行稼働になりません。Worker の `ISSUER` を新しい URL に移してからでないと新しいスタックを作れず、その後、新しいスタックと新しい `roleArn` をデプロイし終えるまで MCP の呼び出しは失敗します（旧ロールは Worker の JWT を受け付けなくなるため）。その方法を取るなら、切り戻しの手順（旧の `ISSUER` と旧の `roleArn` で Worker を再デプロイする。新しい側が動くまで旧スタックは残す）を先に用意してください。

## 開発

ランタイムとコマンドは [mise](https://mise.jdx.dev/) で管理します。`mise tasks` ですべてのタスクを一覧できます。

```
mise install            # ランタイムと道具（node・pnpm・cfn-lint・terraform・tflint・gitleaks）
mise run install        # 依存パッケージ（pnpm install）
mise run test           # Unit + E2E（test:unit / test:e2e。E2E は wrangler dev を起動して検証する）
mise run lint           # biome・型チェック・CloudFormation テンプレートの cfn-lint・Terraform サンプルの検査
mise run fmt            # フォーマット
mise run build          # MCP の Worker（チームの入口を持つ形も）をデプロイせずにバンドルする
mise run dev            # MCP の Worker を手元で起動する
mise run secrets:scan   # gitleaks でコミットの履歴と作業ツリーを検査する
```

検証用: `poc:*` のタスクは実際の AWS か Cloudflare を呼ぶので、明示的に実行したときだけ使います（例 `mise run poc:sts`: MCP の鍵で署名した JWT で `AssumeRoleWithWebIdentity` を流し、正常 1 + 否定 4 ケースを確かめる）。
