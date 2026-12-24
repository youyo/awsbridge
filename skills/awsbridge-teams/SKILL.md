---
name: awsbridge-teams
description: awsbridge のチーム方式（/t/<team>/mcp）の運用。チームの追加と削除、メンバーの追加と除名、アカウントと用途の割り当て、用途の追加、poweruser の有効化、停止と復旧を、下流リポジトリの変更として行う。「チームを追加」「メンバーを外す」「用途を足す」「アカウントを足す」「チーム方式を止める」などで使う。
---

# awsbridge チーム方式の運用

下流（デプロイ用）リポジトリで使う。手順の元は上流の README の「チーム方式」。

**チーム方式は実物の AWS と Cloudflare では未確認。** 本番で初めて使う手順は、先に dev で確かめる。

## 始める前の決まり

- 1 つの手順は 1 つの PR にする。権限が増える変更は、人がレビューしてから反映する。
- デプロイ、`terraform apply`、スタックの作成と更新、secret の登録、停止と復旧は、**利用者の明示の指示があるときだけ**実行する。指示が無ければ、差分と流すコマンドを示して止まる。
- email・アカウント ID・トークンは、公開する場所（PR の本文、ログの貼り付けなど）に書かない。トークンの値は、ファイルにも引数にも書かない。
- 順番: 権限を**足すときは AWS が先**、Worker が後。**外すときは Worker が先**、AWS が後。
- 停止中（`RelayStop` が `none` でない間）は、通常の手順を実行しない。`RelayStop` と `RevokeIssuedBefore` の今の値を書いていないパラメーターのファイルで更新すると、停止と失効が解ける。

## 触る所

| 物 | 場所 |
|---|---|
| チームと割り当て | `config/teams/teams.json` |
| アカウント | `config/teams/accounts.json` |
| 全アカウント共通の値 | `config/teams/relay.json` |
| 用途の定義 | `config/teams/profiles/<用途>.json`（見本は `config/teams.example/profiles/`） |
| テンプレートのパラメーター | `config/teams/params/<アカウントの別名>.json` |
| メンバーの一覧 | Access のポリシー（Terraform なら `infra/cloudflare/` の `teams` 変数の `member_emails`。所属用と MCP Portal 用の 2 つのポリシーが同じ一覧になる） |
| AWS のロール | `infra/aws/awsbridge-team.yaml`（または下流で管理する写し） |

上流の `.gitignore` は `config/teams/` を除いている。版を管理するときは `git add -f config/teams`。

## 毎回の確認

```
mise run teams:build
mise run teams:check
mise run teams:diff -- --base <変更前の config/teams を置いたディレクトリ>
```

- `<変更前の config/teams を置いたディレクトリ>` は、変更前の版を一時ディレクトリに取り出して渡す。
- `teams:check` の FAIL は直す。S6・S7 が「見ていない」の WARN なら、`config/teams/params/` が揃っていない。揃えてから進む。
- `teams:diff` の表は PR に添える。「増」があれば、人のレビュー担当の承認が要る。
- 配置は `mise run teams:deploy`（ビルドと検査が通らなければ配らない）。`mise run deploy:worker` は、チーム用の設定では配らずに止まる。`scripts/wrangler.sh` を直接呼ばない（ビルドも検査も通らずに配れてしまう）。
- 先に、下流の mise の設定に `AWSBRIDGE_WRANGLER_CONFIG`（指定しないと上流の見本が使われる）、`AWSBRIDGE_WRANGLER_ENV`（名前つきの環境を使わないなら空文字）、`AWSBRIDGE_ISSUER` があることを確かめる。

## スタックの更新

アカウントごとに 1 スタック（email 方式のスタックとは別）。

```
aws cloudformation update-stack --stack-name <スタック名> \
  --template-body file://infra/aws/awsbridge-team.yaml \
  --parameters file://config/teams/params/<アカウントの別名>.json \
  --capabilities CAPABILITY_NAMED_IAM
```

ファイルに無いパラメーターは既定値に戻る。更新の前に、いまのスタックの値（`describe-stacks`）とファイルを比べる。初回は `create-stack`。

## チームを追加する

1. ID を決める（`^[a-z0-9-]{1,16}$`）。`teams.json` の `retiredTeamIds` にある ID は使わない。
2. 使うアカウントの `params/<別名>.json` の `ReadOnlyAllowedTeams`（poweruser の用途を与えるなら `PowerUserAllowedTeams` も）に ID を足し、スタックを更新する。
3. Access のポリシー（Allow、include は email だけ）と、パス `/t/<team>/*` の self-hosted アプリを作る（Terraform なら `teams` に足して apply）。所属のポリシーは、ほかのアプリと共有しない（MCP Portal 用の `mcp` 型アプリには、同じメンバーの別のポリシーを付ける）。
4. `teams.json` にチームを足す（`access` は 3 の値、`default` は `<別名>_readonly`、`grants`）。
5. 毎回の確認 → `mise run teams:deploy`。
6. dev で、メンバーが呼べること、メンバーでない人と別のチームの人が拒否されることを確かめる。

## メンバーを追加する

権限が増える変更。

1. チームの Access のポリシーに email を足す（Terraform なら `member_emails`。手で直すなら、所属用と MCP Portal 用の 2 つのポリシーを両方直す。片方だけだとずれる）。
2. `relay.json` の `allowedSourceIdentityPatterns` と、テンプレートの `AllowedSourceIdentities` に合わない email なら、両方を直してスタックを更新する（全アカウント）。
3. MCP Portal の側のポリシーでも許可されているか確かめる。

反映は通常は最長 5 分。

## メンバーを外す

1. チームの Access のポリシーから email を外す（Terraform なら `member_emails`。手で直すなら 2 つのポリシーの両方。急ぐときは、まず所属用を直し、あとで Terraform に反映する）。
2. **email 方式の許可からも外す。** `/mcp` の Access のポリシーと、`AWSBRIDGE_ALLOWED_SUBJECTS`・`AWSBRIDGE_DEBUG_ALLOWED_SUBJECTS`（直したら、アカウントごとに `mise run deploy:aws`）。残っていると `/mcp` から入り続けられる。`*@example.com` のようなパターンは 1 人だけを外せないので、列挙に直すか Access 側で外す。
3. ほかのチームにも入っていないか、全チームの一覧を確かめる。
4. poweruser を使えた人なら、残した物（ジョブ、スケジュール、共有、ポリシーの書き換え）を CloudTrail で調べる（`SourceIdentity` が email）。
5. すぐ止めたい疑いがあるときは「止める」へ。Worker への反映は通常は最長 5 分、Cloudflare の API が失敗し続けると最長 30 分。ポリシーを消したときは、API が 404 を返せば次の読み直しでチームの全員が止まる想定（実物では未確認。別の形で失敗すれば最長 30 分残る）。発行済みの認証情報は最長 15 分残る。

## アカウントと用途の割り当てを変える

- 足す: （新しい組なら）そのアカウントの許可チームを足してスタックを更新 → `teams.json` の `grants` → 毎回の確認 → 配置。
- 外す: `grants` を直して配置 → そのあとで許可チームから外してスタックを更新。`default` が指す割り当ては外せないので、先に `default` を変える。
- 許可チームは空にできない（readonly）。

## 流量の上限を変える

`accounts.json` の `limits` を直して配置する。段階的に配置している間は、新旧の値のうち後から来た要求の値が効くので、**急いで下げるときは、段階的な配置に頼らず 100% で配る**（`mise run teams:deploy` の既定は 100%）。

## 用途を足す・変える

1. `profiles/<用途>.json` を書く（`name` はファイル名と同じ、`role` は `poweruser`、`durationSeconds` は 1〜600、`flags`、`accountValues`、`policy`）。Allow だけ。ビルドが、明示の Deny にある Action、`sts:`、`iam:PassRole` のほかの IAM の書き込み、`*` を含む Action などを拒否する。
2. `accounts.json` の `values` に、用途が使う値（ARN など）を入れる。
3. `iam:PassRole` を使うなら、対象の ARN がテンプレートの `PowerUserPassableEcsTaskRoleArns`・`PowerUserPassableBedrockServiceRoleArns` にあること（各 5 件・840 文字まで）。無ければスタックを先に更新する。
4. `teams.json` の `grants` に足す → 毎回の確認（`durationSeconds` は短く）→ 配置。

用途のポリシーは、ロール（`PowerUserAccess` と明示の Deny）の内側を絞るだけで、ロールに無い権限は増えない。

## poweruser を有効にする（アカウントごと）

1. 対象は `accountRole` が `member` のアカウントだけ。Organizations の管理アカウント、StackSets の委任された管理者や管理アカウントでは有効にしない（テンプレートは確かめられない）。利用者に確認する。
2. スタックのパラメーターに `EnablePowerUser=true`、`PowerUserAudience`（`relay.json` の `audiences.poweruser`）、`PowerUserAllowedTeams` を入れて更新する。
3. `accounts.json` の `enablePowerUser` を `true` にする。
4. wrangler の設定の `oidc_tokens` に `RELAY_TOKEN_POWERUSER` が無ければ足す（環境を使うなら環境ごと）。
5. 「用途を足す・変える」と同じく割り当てて配置する。

## アカウントを追加する

1. `accounts.json` に別名（`[a-z0-9-]` の 24 文字まで）を足し、`params/<別名>.json` を書く。同じアカウントに email 方式のスタックがあれば、`EmailStackExists=true` と `EmailStackName`・`EmailReadOnlyRoleName`・`EmailDebugRoleName`・`EmailIssuerHost`。無ければ `false`。
2. `create-stack` で作る（`--capabilities CAPABILITY_NAMED_IAM`）。
3. `teams.json` の `grants` に足す → 毎回の確認 → 配置。

## チームを削除する

1. `teams.json` からチームを消し、ID を `retiredTeamIds` に入れる（使い回さない）→ 配置。**Worker が先。**
2. 各アカウントの許可チームから ID を外してスタックを更新する。
3. Access のアプリとポリシー、MCP サーバーを消す（Terraform なら `teams` から外して apply）。
4. 最後のチームを消すときは、readonly の許可チームを空にできないので、スタックをどうするか利用者に確認する。

## 止める

**実物では未確認。** どれも email 方式のロールには届かない（そちらは README の該当する手順で止める）。利用者の指示で行う。

| 手段 | 効くこと |
|---|---|
| 全停止: `RelayStop=chain` と `RevokeIssuedBefore=<今より前の UTC>` | 中継ロールと全チーム用ロールに全拒否、OIDC プロバイダーを削除。以前のセッションも拒否。**迷ったらこれを全アカウントに** |
| `RelayStop=readonly` / `poweruser` | その種類のチーム用ロールだけに全拒否 |
| Worker を消す | 新しい発行が止まる。発行済みは最長 15 分残る。同じ Worker の `/mcp` も止まる。作り直すと ID が変わり、`McpWorkerId` の更新が要る |

- スタックの外のロールには届かない。IAM の改変や知らないロールの疑いがあるときは `chain`。
- **停止のパラメーターだけを変える。** テンプレートやほかの値の更新を混ぜない（失敗すると全拒否ごと巻き戻る）。いまのテンプレートを使い、ほかのパラメーターはすべて前の値を使う。

```
aws cloudformation update-stack --stack-name <スタック名> --use-previous-template \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameters ParameterKey=RelayStop,ParameterValue=chain \
    ParameterKey=RevokeIssuedBefore,ParameterValue=<YYYY-MM-DDThh:mm:ssZ> \
    ParameterKey=<ほかの全パラメーター>,UsePreviousValue=true
```

`UsePreviousValue=true` を書かなかったパラメーターは既定値に戻るので、`describe-stacks` で全パラメーターを確かめて、1 つずつ書く。コンソールでは、既存のテンプレートを使う更新で、停止のパラメーターだけを変える。

- 止めたらすぐ、`config/teams/params/<別名>.json` にも同じ `RelayStop` と `RevokeIssuedBefore` を書く（止めるのが先、ファイルは後）。ファイルでの更新で停止が解けるのを防ぎ、下の検査で比べるため。
- 止まったことを確かめる: 拒否される呼び出し、CloudTrail、`teams:collect` と `teams:check -- --snapshot`。A10 の FAIL は、頼んだ停止が実現していない。A10 の WARN（`UPDATE_ROLLBACK_COMPLETE`）は、最後の更新が失敗して巻き戻っている。次の更新が成功するまで出る。
- 復旧: 原因を直してから `RelayStop=none`。ファイルも `RelayStop` だけを `none` に戻す。`RevokeIssuedBefore` は、スタックでもファイルでも残す（すぐ消すと、失効させたセッションが期限まで戻る。消すのは、止めてから 1 時間以上たった後の別の更新で）。失効の時刻（`RevokeIssuedBefore`）は、残していても新しいセッションは通る想定（実物では未確認）。

## 最後に

`mise run teams:check` が FAIL 0 で終わることを確かめ、流した手順、確かめた結果、未確認の点を報告する。実状態まで見るとき（実物では未確認）は、`mise run teams:collect -- --aws --region <リージョン> --access --worker`（アカウントが複数なら `--profile <別名>=<プロファイル>` を全部の別名に。CloudFormation は指定したリージョンだけを読むので、スタックのあるリージョンを `--region` で渡す。email 方式のスタックが別のリージョンなら、それも足す。足さないと A9 が FAIL。Cloudflare の分は読み取り権限の `CLOUDFLARE_API_TOKEN`）のあとに `mise run teams:check -- --snapshot .teams-snapshot`。`.teams-snapshot/` には email とアカウント ID が入るので、共有しない。
