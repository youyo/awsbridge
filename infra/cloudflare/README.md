# Cloudflare Access / MCP Portal の Terraform サンプル

awsbridge Worker を Cloudflare Access と MCP Portal の背後に置くための**参考実装**です。

- 上流の作者は別の IaC で管理しているため、このサンプルを実際に apply しては検証していません。
- CI で保証するのは `terraform fmt` / `terraform validate` / `tflint` が通ることだけです（`bash infra/cloudflare/check.sh`）。
- apply する前に、必ず `terraform plan` の差分を読んでください。

## 作るもの

| リソース | 役割 |
|---|---|
| `cloudflare_zero_trust_access_application.worker` | 接続先のホスト（`worker_host`。例 `awsbridge-mcp.example.com`）を守る self-hosted アプリ（Managed OAuth 有効）。この **AUD** を Worker の `ACCESS_AUD` に設定する。issuer のホストはこのアプリの対象にしない |
| `cloudflare_zero_trust_access_policy.bypass_everyone` / `...application.well_known_bypass` | issuer のホスト（`issuer_host`。例 `awsbridge-oidc-mcp.example.com`）で `/.well-known/openid-configuration` と `/.well-known/jwks.json` を Access の対象外にする。AWS IAM / STS が認証なしで取りに来るため。`issuer_host` を指定しないときは、接続先のホストでこの 2 つのパスだけを対象外にする |
| `cloudflare_zero_trust_access_ai_controls_mcp_server.this` | MCP Portal に登録する MCP サーバー（`https://<worker_host>/mcp`、`auth_type = "oauth"`） |
| `cloudflare_zero_trust_access_application.mcp` | `type = "mcp"` のアプリ。無いと MCP Portal の同意画面に出ない |
| `cloudflare_zero_trust_access_application.portal` / `...ai_controls_mcp_portal.this` | MCP Portal 本体。`create_portal = true` のときだけ作る |

## 前提

- Cloudflare Zero Trust が有効なアカウント
- Zero Trust に登録済みの IdP（その ID を `allowed_idp_ids` に渡す）
- 既存の reusable policy（その ID を `access_policy_ids` に渡す。ログインを許可する利用者はこのポリシーで決める）
- API トークン（環境変数 `CLOUDFLARE_API_TOKEN`）。Access アプリ・ポリシーと MCP サーバー／MCP Portal を編集できる権限が必要
- Worker はデプロイ済みで、`worker_host` と `issuer_host` の Custom Domain が向いていること（`wrangler.jsonc` の `env.prod` を参照）

## 変数

| 変数 | 必須 | 説明 |
|---|---|---|
| `account_id` | はい | Cloudflare アカウント ID |
| `worker_host` | はい | MCP クライアントの接続先のホスト名（スキーム・パスなし。例 `awsbridge-mcp.example.com`。Access で守る） |
| `issuer_host` | いいえ | OIDC issuer のホスト名（スキーム・パスなし。例 `awsbridge-oidc-mcp.example.com`）。接続先と別のホストにするのが基本。未指定なら `worker_host` と同じホスト（workers.dev の試用向け） |
| `allowed_idp_ids` | はい | 許可する IdP の ID 一覧 |
| `access_policy_ids` | はい | 適用する既存 reusable policy の ID 一覧（先頭ほど優先） |
| `name` | いいえ | リソース名の接頭辞（既定 `awsbridge`） |
| `session_duration` | いいえ | アプリのセッション期間（既定 `24h`） |
| `create_portal` | いいえ | `true` で MCP Portal も作る（既定 `false`） |
| `portal_hostname` | `create_portal` 時 | MCP Portal のホスト名 |
| `portal_oauth_allowed_uris` | いいえ | MCP Portal の DCR で許可するリダイレクト URI |
| `portal_session_duration` | いいえ | MCP Portal のセッション期間（既定 `24h`） |

`terraform.tfvars.example` をコピーして `terraform.tfvars` を作り、自分の値に置き換えます。`terraform.tfvars` と state は gitignore 済みです。

## 手順

```sh
cd infra/cloudflare
cp terraform.tfvars.example terraform.tfvars   # 編集する
export CLOUDFLARE_API_TOKEN=...
terraform init
terraform plan
terraform apply
```

撤去するときは `terraform destroy` です。state はローカルに置かれるので、失くさないでください（チームで使うなら `versions.tf` に remote backend を足す）。

## apply 後にやること

1. 出力 `worker_access_aud` を `mise.local.toml` の `AWSBRIDGE_ACCESS_AUD` に入れ、`mise run secrets` で Worker の secret `ACCESS_AUD` に登録する。`mcp_access_aud` や MCP Portal の AUD は使わない（STS の信頼にも使わない）。
2. issuer のホストに来た `/mcp` は Access を通らず、Worker の Access JWT の検証で 401 になる。`curl -i https://<issuer_host>/mcp` が 401、`https://<issuer_host>/.well-known/openid-configuration` が 200 になることを確かめる。workers.dev と Preview URL は Worker の設定（`workers_dev` / `preview_urls` を `false`）で閉じる。
3. `auth_type = "oauth"` の MCP サーバーを API / Terraform で作ると、管理者の資格がなく `waiting` のままになることがある。ダッシュボードの MCP servers から一度認証して Ready にする。

## チーム方式（`teams.tf`。実物では未確認）

`teams` を指定すると、チーム方式の入口（`/t/<team>/mcp`）の分を追加します。指定しなければ（既定 `{}`）何も作らず、上の構成は変わりません。この部分は、実物の Cloudflare では動きを確かめていません。特に、パスを絞ったアプリの AUD が Worker に届くこと、MCP Portal から `/t/<team>/mcp` に利用者ごとに接続できることは、dev で確かめてください。全体の手順はリポジトリの README の「チーム方式」を参照してください。

| 変数 | 必須 | 説明 |
|---|---|---|
| `teams` | いいえ | `{ "<チーム ID>" = { member_emails = [...] } }`。チーム ID は `^[a-z0-9-]{1,16}$`。email はワイルドカードなし |

チームごとに、reusable policy を 2 つ（どちらも Allow、include は同じ `member_emails` から作る email だけ）、パス `/t/<team>/*` の self-hosted アプリ、MCP サーバー、`type = "mcp"` のアプリを作ります。ポリシーの 1 つは self-hosted アプリ用（Worker が所属の確認に読むのはこちら）、もう 1 つは `type = "mcp"` のアプリ用です。`mise run teams:check -- --snapshot` は、所属のポリシーをほかのアプリと共有していると FAIL にするため、分けています。`create_portal = true` なら MCP Portal にも `on_behalf = true` で登録します。

- **ポリシーを Terraform の外（ダッシュボードや API）で手で変えると、2 つのポリシーがずれます。** 片方だけを直すと、MCP Portal の表示や接続と、Worker の所属の判定が食い違います。メンバーの変更は `member_emails` で行ってください。急いで手で直すときは 2 つとも直し、あとで Terraform に反映します。
- ポリシーには、email の include のほかの規則（exclude・require・ドメインやグループの include）を足さないでください。Worker はそのチームを全員拒否します。メンバーの追加と削除は `member_emails` を直して apply します。
- 出力 `team_access` の値を、`config/teams/teams.json` の各チームの `access` に書きます。
- `create_portal = false` のときは、出力 `team_mcp_server_ids` を、MCP Portal を管理している側の `servers` に `on_behalf = true` で追加します。
- 利用者が MCP Portal にログインするには、MCP Portal の側のポリシー（`access_policy_ids`）でも許可されている必要があります。
- 所属の読み取り用の API トークン（`ACCESS_POLICY_READ_TOKEN`）は、この Terraform では作りません。読み取りだけの権限で別に作り、`mise run teams:secret` で登録します。

## MCP Portal 側の注意

- MCP Portal の **Require user auth は Enabled にする**（Terraform では portal の `servers[].on_behalf = true`）。Disabled（`false`）だと MCP Portal が管理者の資格を全員で共用して接続し、全員が管理者の身元で AWS のロールを引き受けてしまう。既存の MCP Portal に足す場合も必ず `on_behalf = true` にする。MCP Portal の画面で、このサーバーに利用者ごとの「Sign Out」が出ていれば利用者ごとの認証になっている。
- MCP Portal は `tools/list` を管理者の資格で同期・キャッシュするため、利用者ごとの `aws_profile` enum の注入は効かない。認可は `tools/call` 側で強制される。
- Code Mode（Required）では tools が 2 つに集約され、`aws_profile` 引数の説明が届きにくい。

詳しくは [`docs/specs/architecture.md`](../../docs/specs/architecture.md) の「MCP Portal 背後に置くことの制約」を参照してください。

### 既存の MCP Portal を使う場合

`cloudflare_zero_trust_access_ai_controls_mcp_portal` は `servers` の一覧全体を所有します。同じ MCP Portal を別の Terraform や手作業でも管理していると、片方の apply でもう片方の登録が消えるため、共存管理できません。

既存の MCP Portal を使うなら `create_portal = false`（既定）のままにします。出力 `mcp_server_id` を、MCP Portal を管理している側の `servers` に追加するか、ダッシュボードで追加してください。

## 検証

```sh
bash infra/cloudflare/check.sh
```

`terraform fmt -check`、`terraform init -backend=false`、`terraform validate`、`tflint` を順に実行します。Cloudflare には接続しません。

## provider 5.27.0 の注意

`type = "mcp"` のアプリには `cors_headers` / `enable_binding_cookie` / `options_preflight_bypass` を設定できません。API 側に残る既定値との差分を避けるため、`lifecycle.ignore_changes` で無視しています。
