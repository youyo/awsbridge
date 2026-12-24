# チーム方式（/t/<team>/mcp）の例。var.teams が空（既定）なら何も作らない。
# 実物の Cloudflare では未確認（apply していない。CI で確かめるのは fmt / validate / tflint だけ）。
#
# チームごとに作るもの:
#   - reusable policy を 2 つ（どちらも Allow。include は同じ member_emails から作る email の一覧だけ）。
#     1 つは self-hosted アプリ用で、Worker はこれを読んで所属を確かめる（exclude・require・email のほかの規則を
#     足すと、そのチームは全員が拒否される）。もう 1 つは MCP Portal 用の mcp 型アプリ用。teams:check は、
#     所属のポリシーをほかのアプリと共有していると FAIL にするので、分けている。
#     Terraform の外で片方だけを手で直すと 2 つがずれる。
#   - パス /t/<team>/* の self-hosted アプリ（この AUD がそのチームの aud になる。ホスト全体のアプリより具体的なので優先される）
#   - MCP サーバー（/t/<team>/mcp）と、MCP Portal 用の mcp 型アプリ
# どのアプリにも、そのチーム用のポリシーだけを付ける（var.access_policy_ids は付けない）。

variable "teams" {
  description = "チーム方式のチーム。鍵はチーム ID（a-z・0-9・- の 16 文字まで）。member_emails はワイルドカードなしの email の一覧"
  type = map(object({
    member_emails = list(string)
  }))
  default = {}

  validation {
    condition     = alltrue([for id in keys(var.teams) : can(regex("^[a-z0-9-]{1,16}$", id))])
    error_message = "チーム ID は ^[a-z0-9-]{1,16}$ にする。"
  }

  # email は STS の SourceIdentity にそのまま使うので、その形（64 文字まで）に合わせる。
  validation {
    condition = alltrue([
      for team in values(var.teams) :
      length(team.member_emails) > 0 && alltrue([
        for email in team.member_emails :
        can(regex("^[A-Za-z0-9_+=,.@-]+@[A-Za-z0-9.-]+$", email)) && length(email) <= 64
      ])
    ])
    error_message = "member_emails は 1 件以上。各 email は 64 文字までで、英数字と _+=,.@- だけにする。"
  }
}

resource "cloudflare_zero_trust_access_policy" "team" {
  for_each = var.teams

  account_id = var.account_id
  name       = "${var.name}-team-${each.key}"
  decision   = "allow"

  include = [
    for email in each.value.member_emails : {
      email = {
        email = email
      }
    }
  ]
}

# MCP Portal 用の mcp 型アプリのポリシー。Worker は読まない。include は所属のポリシーと同じ一覧にする。
resource "cloudflare_zero_trust_access_policy" "team_portal" {
  for_each = var.teams

  account_id = var.account_id
  name       = "${var.name}-team-${each.key}-portal"
  decision   = "allow"

  include = [
    for email in each.value.member_emails : {
      email = {
        email = email
      }
    }
  ]
}

resource "cloudflare_zero_trust_access_application" "team" {
  for_each = var.teams

  account_id                = var.account_id
  name                      = "${var.name}-team-${each.key}"
  type                      = "self_hosted"
  allowed_idps              = var.allowed_idp_ids
  auto_redirect_to_identity = true
  session_duration          = var.session_duration

  destinations = [
    {
      type = "public"
      uri  = "${var.worker_host}/t/${each.key}/*"
    },
  ]

  oauth_configuration = {
    enabled = true
    dynamic_client_registration = {
      enabled                = true
      allow_any_on_localhost = true
      allow_any_on_loopback  = true
      allowed_uris           = local.oauth_redirect_uris
    }
  }

  policies = [
    {
      id         = cloudflare_zero_trust_access_policy.team[each.key].id
      precedence = 1
    },
  ]
}

resource "cloudflare_zero_trust_access_ai_controls_mcp_server" "team" {
  for_each = var.teams

  id                               = "${var.name}-${each.key}"
  account_id                       = var.account_id
  name                             = "${var.name}-${each.key}"
  hostname                         = "https://${var.worker_host}/t/${each.key}/mcp"
  auth_type                        = "oauth"
  secure_web_gateway               = true
  is_shared_oauth_callback_enabled = false
}

resource "cloudflare_zero_trust_access_application" "team_mcp" {
  for_each = var.teams

  account_id                = var.account_id
  name                      = "${var.name}-${each.key}-mcp"
  type                      = "mcp"
  allowed_idps              = var.allowed_idp_ids
  auto_redirect_to_identity = true
  session_duration          = var.session_duration

  destinations = [
    {
      type          = "via_mcp_server_portal"
      mcp_server_id = cloudflare_zero_trust_access_ai_controls_mcp_server.team[each.key].id
    },
  ]

  policies = [
    {
      id         = cloudflare_zero_trust_access_policy.team_portal[each.key].id
      precedence = 1
    },
  ]

  lifecycle {
    # main.tf の mcp 型アプリと同じ理由。
    ignore_changes = [cors_headers, enable_binding_cookie, options_preflight_bypass]
  }
}

output "team_access" {
  description = "teams.json の各チームの access に書く値（self-hosted アプリと、そのポリシーのもの）"
  value = {
    for id, app in cloudflare_zero_trust_access_application.team : id => {
      accountId = var.account_id
      appId     = app.id
      aud       = app.aud
      policyId  = cloudflare_zero_trust_access_policy.team[id].id
    }
  }
}

output "team_mcp_server_ids" {
  description = "チームの MCP サーバーの ID。既存の portal を使う場合は portal の servers にこれを足す（on_behalf = true）"
  value       = { for id, server in cloudflare_zero_trust_access_ai_controls_mcp_server.team : id => server.id }
}
