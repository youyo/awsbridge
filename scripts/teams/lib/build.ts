// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 用途の Policy の ${NAME} を文字列として扱う
// チーム方式の設定（teams.json・accounts.json・relay.json・profiles/*.json）を検証し、
// Worker に取り込む 1 つの設定（TeamsBundle）に展開する。外に出ない（読むのはディレクトリだけ）。
// エラー文には場所と理由だけを入れ、値（ARN・アカウント ID・email）は入れない。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTION_RE,
  descriptionOf,
  durationOf,
  FLAG_NAMES,
  fail,
  fields,
  limitsOf,
  list,
  NAME_RE,
  namedEntries,
  POLICY_CHARS_RE,
  PROFILE_ID_MAX_CHARS,
  parseTeamsBundle,
  REGION_RE,
  ROLE_ARN_RE,
  record,
  safeKey,
  TEAM_ID_RE,
  text,
} from "../../../src/teams/config";
import {
  DEFAULT_ACCOUNT_LIMITS,
  DENY_OUTSIDE_AWS_MCP_STATEMENT,
  POLICY_MAX_CHARS,
  POLICY_WARN_CHARS,
} from "../../../src/teams/constants";
import type {
  AccountLimits,
  BundleAccount,
  BundleProfile,
  BundleTeam,
  FlagName,
  TeamsBundle,
} from "../../../src/teams/types";
import {
  type AccountValue,
  ExpandError,
  expandStatements,
  placeholdersOf,
  type ValueEmptyPolicy,
} from "./expand";

export interface TeamsSources {
  teams: unknown; // teams.json
  accounts: unknown; // accounts.json
  relay: unknown; // relay.json
  profiles: Record<string, unknown>; // 鍵 = profiles/<name>.json の name
}

/**
 * チーム用ロールの明示の Deny が並べる Action。用途には書けない。
 * テンプレートの Mappings.DenyActions と同じもの（テストで突き合わせる）。
 */
export const DENIED_ACTIONS: readonly string[] = [
  // 証跡
  "cloudtrail:StopLogging",
  "cloudtrail:DeleteTrail",
  "cloudtrail:UpdateTrail",
  "cloudtrail:PutEventSelectors",
  "cloudtrail:DeleteEventDataStore",
  "cloudtrail:UpdateEventDataStore",
  "cloudtrail:StopEventDataStoreIngestion",
  // ロールの連鎖
  "sts:AssumeRole",
  "sts:AssumeRoleWithWebIdentity",
  "sts:AssumeRoleWithSAML",
  "sts:AssumeRoot",
  "sts:GetFederationToken",
  "sts:GetSessionToken",
  "sts:GetWebIdentityToken",
  // 身元と権限を作る操作
  "iam:CreateUser",
  "iam:CreateAccessKey",
  "iam:CreateLoginProfile",
  "iam:UpdateLoginProfile",
  "iam:CreateRole",
  "iam:UpdateAssumeRolePolicy",
  "iam:CreateOpenIDConnectProvider",
  "iam:AddClientIDToOpenIDConnectProvider",
  "iam:CreateSAMLProvider",
  "iam:CreateServiceSpecificCredential",
  "iam:UploadSSHPublicKey",
  "iam:UploadSigningCertificate",
  "iam:AttachUserPolicy",
  "iam:PutUserPolicy",
  "iam:AttachRolePolicy",
  "iam:PutRolePolicy",
  "iam:AddUserToGroup",
  "iam:AttachGroupPolicy",
  "iam:PutGroupPolicy",
  "iam:CreatePolicy",
  "iam:CreatePolicyVersion",
  "iam:SetDefaultPolicyVersion",
  "iam:DeleteRolePermissionsBoundary",
  "iam:PutRolePermissionsBoundary",
  "iam:DeleteUserPermissionsBoundary",
  "iam:PutUserPermissionsBoundary",
  "iam:TagRole",
  "identitystore:CreateUser",
  "identitystore:CreateGroupMembership",
  "sso:CreateAccountAssignment",
  "sso:CreatePermissionSet",
  "sso:PutInlinePolicyToPermissionSet",
  "sso:AttachManagedPolicyToPermissionSet",
  "sso:AttachCustomerManagedPolicyReferenceToPermissionSet",
  "sso:DeletePermissionsBoundaryFromPermissionSet",
  "sso:PutPermissionsBoundaryToPermissionSet",
  "rolesanywhere:CreateTrustAnchor",
  "rolesanywhere:CreateProfile",
  "rolesanywhere:UpdateProfile",
  "rolesanywhere:UpdateTrustAnchor",
  "rolesanywhere:EnableTrustAnchor",
  "rolesanywhere:EnableProfile",
  "cognito-identity:GetOpenIdTokenForDeveloperIdentity",
  "cognito-identity:SetIdentityPoolRoles",
  "cognito-identity:UpdateIdentityPool",
  "eks:CreateAccessEntry",
  "eks:UpdateAccessEntry",
  "eks:AssociateAccessPolicy",
  // 秘密の読み取り
  "ssm:GetParameter",
  "ssm:GetParameters",
  "ssm:GetParametersByPath",
  "ssm:GetParameterHistory",
  "ssm:PutResourcePolicy",
  "ssm:DeleteResourcePolicy",
  "secretsmanager:GetSecretValue",
  "secretsmanager:BatchGetSecretValue",
  "secretsmanager:PutResourcePolicy",
  "secretsmanager:DeleteResourcePolicy",
  "secretsmanager:AssociateCrossAccountReplica",
  // 取り消せない購入
  "ec2:PurchaseReservedInstancesOffering",
  "ec2:PurchaseHostReservation",
  "ec2:PurchaseScheduledInstances",
  "ec2:PurchaseCapacityBlock",
  "ec2:PurchaseCapacityBlockExtension",
  "memorydb:PurchaseReservedNodesOffering",
  "savingsplans:CreateSavingsPlan",
  "rds:PurchaseReservedDBInstancesOffering",
  "elasticache:PurchaseReservedCacheNodesOffering",
  "redshift:PurchaseReservedNodeOffering",
  "es:PurchaseReservedInstanceOffering",
  "dynamodb:PurchaseReservedCapacityOfferings",
  "route53domains:RegisterDomain",
  "route53domains:TransferDomain",
  "route53domains:RenewDomain",
  "aws-marketplace:Subscribe",
  "aws-marketplace:AcceptAgreementRequest",
  "aws-marketplace:CreateAgreementRequest",
  // KMS の鍵の破壊と方針
  "kms:ScheduleKeyDeletion",
  "kms:DeleteImportedKeyMaterial",
  "kms:PutKeyPolicy",
  "kms:DisableKey",
  "kms:DeleteCustomKeyStore",
  "kms:DisconnectCustomKeyStore",
  "kms:UpdateCustomKeyStore",
  "kms:ReplicateKey",
  "kms:UpdateAlias",
  "kms:DeleteAlias",
  "kms:RevokeGrant",
  "kms:RetireGrant",
  "kms:UntagResource",
  // 秘密の書き換えと削除
  "secretsmanager:PutSecretValue",
  "secretsmanager:UpdateSecret",
  "secretsmanager:DeleteSecret",
  "secretsmanager:UpdateSecretVersionStage",
  "secretsmanager:RotateSecret",
  "secretsmanager:CancelRotateSecret",
  "secretsmanager:RestoreSecret",
  "secretsmanager:ReplicateSecretToRegions",
  "secretsmanager:RemoveRegionsFromReplication",
  "secretsmanager:StopReplicationToReplica",
  "secretsmanager:DisassociateCrossAccountReplica",
  "secretsmanager:UntagResource",
  "ssm:PutParameter",
  "ssm:DeleteParameter",
  "ssm:DeleteParameters",
  "ssm:LabelParameterVersion",
  "ssm:UnlabelParameterVersion",
  "ssm:AddTagsToResource",
  "ssm:RemoveTagsFromResource",
];
const DENIED = new Set(DENIED_ACTIONS.map((a) => a.toLowerCase()));

const ACCOUNT_ROLES = ["member", "management", "delegated-admin", "stackset-admin"];
const VALUE_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const AUDIENCE_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
const ROLE_NAME_RE = /^[A-Za-z0-9_+=.@-]{1,64}$/;
const PATH_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;
const PATH_MAX_CHARS = 32;
// * は局所部だけ
const IDENTITY_PATTERN_RE = /^[a-z0-9._+*-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const VIA_SERVICE_RE = /^[a-z0-9-]+\.(\*|[a-z0-9-]+)\.amazonaws\.com$/;

// ---- 読み込み ----

function readJson(path: string, label: string): unknown {
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    return fail(label, "読めない");
  }
  try {
    return JSON.parse(source);
  } catch {
    // Node の文面には中身の一部が入るので出さない
    return fail(label, "JSON ではない");
  }
}

function profileFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("."))
      .sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    return fail("profiles", "読めない");
  }
}

/** 設定のディレクトリ（下流の config/teams/）を読む。 */
export function readTeamsSources(dir: string): TeamsSources {
  return {
    teams: readJson(join(dir, "teams.json"), "teams.json"),
    accounts: readJson(join(dir, "accounts.json"), "accounts.json"),
    relay: readJson(join(dir, "relay.json"), "relay.json"),
    profiles: Object.fromEntries(
      profileFiles(join(dir, "profiles")).map((file) => {
        const name = file.slice(0, -".json".length);
        return [name, readJson(join(dir, "profiles", file), `profiles/${safeKey(name)}.json`)];
      }),
    ),
  };
}

// ---- relay.json ----

interface Relay {
  path: string;
  roleNames: { relay: string; readonly: string; poweruser: string };
}

/** 生成物に使うのは path とロール名だけ。ほかもテンプレートに渡す値なので、同じ形を求める。 */
function relayOf(raw: unknown): Relay {
  const o = fields(raw, "relay", [
    "cloudflareAccountId",
    "workerId",
    "audiences",
    "path",
    "roleNames",
    "allowedSourceIdentityPatterns",
  ]);
  text(o.cloudflareAccountId, "relay.cloudflareAccountId", /^[0-9a-f]{32}$/);
  text(o.workerId, "relay.workerId", /^[A-Za-z0-9_-]{1,64}$/);

  const aud = fields(o.audiences, "relay.audiences", ["readonly", "poweruser"]);
  const readonlyAud = text(aud.readonly, "relay.audiences.readonly", AUDIENCE_RE);
  if (text(aud.poweruser, "relay.audiences.poweruser", AUDIENCE_RE) === readonlyAud)
    fail("relay.audiences", "種類ごとに違う値にする");

  const path = text(o.path, "relay.path", PATH_RE);
  if (path.length > PATH_MAX_CHARS) fail("relay.path", `${PATH_MAX_CHARS} 文字を超えている`);

  const names = fields(o.roleNames, "relay.roleNames", ["relay", "readonly", "poweruser"]);
  const roleNames = {
    relay: text(names.relay, "relay.roleNames.relay", ROLE_NAME_RE),
    readonly: text(names.readonly, "relay.roleNames.readonly", ROLE_NAME_RE),
    poweruser: text(names.poweruser, "relay.roleNames.poweruser", ROLE_NAME_RE),
  };
  // IAM のロール名は大小を区別しない
  if (new Set(Object.values(roleNames).map((n) => n.toLowerCase())).size !== 3)
    fail("relay.roleNames", "名前が重なっている");

  for (const pattern of list(
    o.allowedSourceIdentityPatterns,
    "relay.allowedSourceIdentityPatterns",
  ))
    text(pattern, "relay.allowedSourceIdentityPatterns", IDENTITY_PATTERN_RE);
  return { path, roleNames };
}

// ---- profiles/<name>.json ----

interface Definition {
  description: string;
  durationSeconds: number;
  flags: FlagName[];
  accountValues: Record<string, ValueEmptyPolicy>;
  statements: unknown[];
}

interface Statement {
  Effect: string;
  Action: string[];
  Resource: string | string[];
  Condition?: Record<string, Record<string, string | string[]>>;
}

const strings = (value: unknown, where: string): string[] =>
  (Array.isArray(value) ? list(value, where) : [value]).map((v) => text(v, where));

/** 作者が書いた 1 文（展開の前）の書き方の規則。 */
function checkStatement(value: unknown, where: string): void {
  const s = fields(value, where, ["Effect", "Action", "Resource"], ["Condition"]);
  if (s.Effect !== "Allow") fail(`${where}.Effect`, "Allow だけ");

  const actions = list(s.Action, `${where}.Action`).map((a) => {
    const action = text(a, `${where}.Action`, ACTION_RE);
    const lower = action.toLowerCase();
    if (DENIED.has(lower)) fail(`${where}.Action`, "明示の Deny にある Action");
    if (lower.startsWith("sts:")) fail(`${where}.Action`, "sts は書けない");
    if (lower.startsWith("iam:") && !/^iam:(get|list)|^iam:passrole$/.test(lower))
      fail(`${where}.Action`, "IAM の書き込みは書けない");
    return lower;
  });

  for (const r of strings(s.Resource, `${where}.Resource`))
    if (r !== "*" && !r.startsWith("arn:") && !/^\$\{[A-Z][A-Z0-9_]*\}$/.test(r))
      fail(`${where}.Resource`, "ARN か * にする");

  const condition: Record<string, Record<string, string[]>> = {};
  if (s.Condition !== undefined)
    for (const [operator, keys] of Object.entries(record(s.Condition, `${where}.Condition`)))
      condition[operator] = Object.fromEntries(
        Object.entries(record(keys, `${where}.Condition`)).map(([key, v]) => [
          key,
          strings(v, `${where}.Condition`),
        ]),
      );

  if (actions.includes("iam:passrole")) {
    const services = condition.StringEquals?.["iam:PassedToService"];
    if (!services || services.some((v) => /[*?]/.test(v)))
      fail(`${where}.Condition`, "PassRole は iam:PassedToService を StringEquals で限る");
  }
  if (actions.includes("kms:decrypt")) {
    const via =
      condition.StringEquals?.["kms:ViaService"] ?? condition.StringLike?.["kms:ViaService"];
    if (!via?.every((v) => VIA_SERVICE_RE.test(v)))
      fail(`${where}.Condition`, "kms:Decrypt は kms:ViaService で限る");
  }
}

/** 展開の後の 1 文。値として入ってきた Resource を見る。 */
function checkExpanded(value: unknown, where: string): void {
  const s = value as Statement;
  const passRole = s.Action.some((a) => a.toLowerCase() === "iam:passrole");
  for (const r of [s.Resource].flat()) {
    if (r !== "*" && !r.startsWith("arn:")) fail(`${where}.Resource`, "ARN か * にする");
    // ROLE_ARN_RE は * も ? も通さない
    if (passRole && !ROLE_ARN_RE.test(r))
      fail(`${where}.Resource`, "PassRole はロールの ARN を列挙する");
  }
}

function definitionOf(file: string, raw: unknown): Definition {
  const where = `profiles.${safeKey(file)}`;
  if (!NAME_RE.test(file)) fail(where, "名前の形が不正");
  if (file === "readonly") fail(where, "readonly は定義できない");
  const o = fields(raw, where, [
    "name",
    "role",
    "description",
    "durationSeconds",
    "flags",
    "accountValues",
    "policy",
  ]);
  if (o.name !== file) fail(`${where}.name`, "ファイル名と違う");
  if (o.role !== "poweruser") fail(`${where}.role`, "poweruser だけ");

  const flags = fields(o.flags, `${where}.flags`, FLAG_NAMES);
  for (const name of FLAG_NAMES)
    if (typeof flags[name] !== "boolean") fail(`${where}.flags.${name}`, "真偽値ではない");

  const accountValues = Object.fromEntries(
    namedEntries(o.accountValues, `${where}.accountValues`, VALUE_NAME_RE).map(
      ([name, v, at]): [string, ValueEmptyPolicy] => {
        if (v !== "omitStatement" && v !== "fail") return fail(at, "omitStatement か fail");
        return [name, v];
      },
    ),
  );

  const policy = fields(o.policy, `${where}.policy`, ["Version", "Statement"]);
  if (policy.Version !== "2012-10-17") fail(`${where}.policy.Version`, "不正");
  const statements = list(policy.Statement, `${where}.policy.Statement`);
  for (const statement of statements) checkStatement(statement, `${where}.policy.Statement`);

  const used = expanding(where, () => placeholdersOf(statements));
  const declared = Object.keys(accountValues);
  if (used.size !== declared.length || !declared.every((name) => used.has(name)))
    fail(`${where}.accountValues`, "Policy の ${...} と一致しない");

  return {
    description: descriptionOf(o.description, `${where}.description`),
    durationSeconds: durationOf(o.durationSeconds, `${where}.durationSeconds`),
    flags: FLAG_NAMES.filter((name) => flags[name] === true),
    accountValues,
    statements,
  };
}

/** 展開の失敗を、場所つきの設定の失敗にする。 */
function expanding<T>(where: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof ExpandError) return fail(where, e.message);
    throw e;
  }
}

// ---- accounts.json ----

interface Account {
  accountId: string;
  enablePowerUser: boolean;
  targetRegion?: string;
  limits: AccountLimits;
  values: Record<string, AccountValue>;
}

function accountOf(value: unknown, where: string, valueNames: Set<string>): Account {
  const o = fields(
    value,
    where,
    ["accountId", "accountRole", "enablePowerUser"],
    ["targetRegion", "limits", "values"],
  );
  if (!ACCOUNT_ROLES.includes(o.accountRole as string)) fail(`${where}.accountRole`, "未知の値");
  if (typeof o.enablePowerUser !== "boolean") fail(`${where}.enablePowerUser`, "真偽値ではない");
  if (o.enablePowerUser && o.accountRole !== "member")
    fail(`${where}.enablePowerUser`, "member のアカウントだけ");
  const values = o.values === undefined ? {} : record(o.values, `${where}.values`);
  for (const name of Object.keys(values))
    if (!valueNames.has(name)) fail(`${where}.values`, `未知の鍵 ${safeKey(name)}`);
  return {
    accountId: text(o.accountId, `${where}.accountId`, /^\d{12}$/),
    enablePowerUser: o.enablePowerUser as boolean,
    ...(o.targetRegion === undefined
      ? {}
      : { targetRegion: text(o.targetRegion, `${where}.targetRegion`, REGION_RE) }),
    limits: {
      ...DEFAULT_ACCOUNT_LIMITS,
      ...(o.limits === undefined ? {} : limitsOf(o.limits, `${where}.limits`, true)),
    },
    values: values as Record<string, AccountValue>,
  };
}

function bundleAccount(account: Account, relay: Relay): BundleAccount {
  const arn = (name: string) => `arn:aws:iam::${account.accountId}:role/${relay.path}/${name}`;
  return {
    relayRoleArn: arn(relay.roleNames.relay),
    roleArns: {
      readonly: arn(relay.roleNames.readonly),
      ...(account.enablePowerUser ? { poweruser: arn(relay.roleNames.poweruser) } : {}),
    },
    ...(account.targetRegion === undefined ? {} : { targetRegion: account.targetRegion }),
    limits: account.limits,
  };
}

// ---- teams.json ----

interface TeamSource {
  id: string;
  where: string;
  access: BundleTeam["access"];
  default: string;
  grants: [string, string[]][];
}

function teamsOf(raw: unknown): TeamSource[] {
  const o = fields(raw, "teams.json", ["teams"], ["retiredTeamIds"]);
  const retired = o.retiredTeamIds ?? [];
  if (!Array.isArray(retired)) fail("retiredTeamIds", "配列ではない");
  const retiredIds = new Set(
    (retired as unknown[]).map((id) => text(id, "retiredTeamIds", TEAM_ID_RE)),
  );
  return namedEntries(o.teams, "teams", TEAM_ID_RE).map(([id, value, where]) => {
    if (retiredIds.has(id)) fail(where, "退役した ID は使えない");
    const t = fields(value, where, ["access", "default", "grants"], ["emailOverlapAccepted"]);
    // 宣言は検査（email 方式との重なり）だけが読む。生成物には入れない
    if (t.emailOverlapAccepted !== undefined) {
      const at = `${where}.emailOverlapAccepted`;
      descriptionOf(fields(t.emailOverlapAccepted, at, ["reason"]).reason, `${at}.reason`);
    }
    const a = fields(t.access, `${where}.access`, ["accountId", "appId", "aud", "policyId"]);
    return {
      id,
      where,
      access: {
        accountId: text(a.accountId, `${where}.access.accountId`),
        appId: text(a.appId, `${where}.access.appId`),
        aud: text(a.aud, `${where}.access.aud`),
        policyId: text(a.policyId, `${where}.access.policyId`),
      },
      default: text(t.default, `${where}.default`),
      grants: namedEntries(t.grants, `${where}.grants`, NAME_RE).map(
        ([alias, names, at]): [string, string[]] => [
          alias,
          list(names, at).map((n) => text(n, at, NAME_RE)),
        ],
      ),
    };
  });
}

const configVersionOf = (a: BundleTeam["access"]) =>
  createHash("sha256")
    .update(JSON.stringify([a.accountId, a.appId, a.aud, a.policyId]))
    .digest("hex");

/** 用途の Policy を 1 つのアカウントの値で展開し、固定の Deny を足して圧縮する。 */
// 未確認: GetScopedCredentials がこの形の Policy を受け、2,048 文字以内ならセッショントークンの大きさの上限にも収まる前提
// 未確認: 用途の Policy で AWS MCP の各ツールが動き、durationSeconds の後も長いタスクを追え、
// リソース側のポリシーだけでは子に権限が増えない前提（定義の JSON にはコメントを書けないので、ここに置く）
function policyFor(definition: Definition, account: Account, where: string): string {
  const statements = expanding(where, () =>
    expandStatements(definition.statements, {
      declared: definition.accountValues,
      values: account.values,
    }),
  );
  if (statements.length === 0) fail(where, "Allow の文が残らない");
  for (const statement of statements) checkExpanded(statement, where);
  const policy = JSON.stringify({
    Version: "2012-10-17",
    Statement: [...statements, DENY_OUTSIDE_AWS_MCP_STATEMENT],
  });
  if (!POLICY_CHARS_RE.test(policy)) fail(where, "Policy に使えない文字がある");
  if (policy.length > POLICY_MAX_CHARS)
    fail(where, `Policy が ${POLICY_MAX_CHARS} 文字を超えている（${policy.length} 文字）`);
  return policy;
}

// ---- 組み立て ----

/** 定義を検証して生成物を作る。1 つでも外れたら TeamsConfigError。 */
export function buildTeamsBundle(sources: TeamsSources): {
  bundle: TeamsBundle;
  warnings: string[];
} {
  const relay = relayOf(sources.relay);
  const definitions = new Map(
    Object.keys(sources.profiles)
      .sort()
      .map((file) => [file, definitionOf(file, sources.profiles[file])]),
  );
  const valueNames = new Set(
    [...definitions.values()].flatMap((d) => Object.keys(d.accountValues)),
  );
  const accounts = new Map(
    namedEntries(sources.accounts, "accounts", NAME_RE).map(([alias, value, at]) => [
      alias,
      accountOf(value, at, valueNames),
    ]),
  );
  const teams = teamsOf(sources.teams);

  // どのアカウントでどの用途を使うか
  const granted = new Map<string, Set<string>>();
  for (const team of teams)
    for (const [alias, names] of team.grants) {
      const at = `${team.where}.grants.${alias}`;
      const account = accounts.get(alias);
      if (!account) fail(at, "アカウントが定義に無い");
      for (const name of names) {
        if (`${alias}_${name}`.length > PROFILE_ID_MAX_CHARS) fail(at, "<別名>_<用途> が長すぎる");
        if (name === "readonly") continue;
        if (!definitions.has(name)) fail(at, "用途の定義が無い");
        if (!account?.enablePowerUser) fail(at, "poweruser を置かないアカウントには与えられない");
        granted.set(name, (granted.get(name) ?? new Set()).add(alias));
      }
    }

  const warnings: string[] = [];
  const profiles: [string, BundleProfile][] = [];
  for (const [name, definition] of definitions) {
    const aliases = granted.get(name);
    if (!aliases) continue;
    const policies: [string, string][] = [];
    for (const [alias, account] of accounts) {
      if (!aliases.has(alias)) continue;
      const where = `profiles.${name}（${alias}）`;
      const policy = policyFor(definition, account, where);
      if (policy.length > POLICY_WARN_CHARS)
        warnings.push(`${where}: Policy が ${policy.length} 文字（上限 ${POLICY_MAX_CHARS}）`);
      policies.push([alias, policy]);
    }
    const { description, durationSeconds, flags } = definition;
    profiles.push([
      name,
      {
        role: "poweruser",
        description,
        durationSeconds,
        flags,
        policies: Object.fromEntries(policies),
      },
    ]);
  }

  const bundle: TeamsBundle = {
    formatVersion: 1,
    accounts: Object.fromEntries(
      [...accounts].map(([alias, account]) => [alias, bundleAccount(account, relay)]),
    ),
    profiles: Object.fromEntries(profiles),
    teams: Object.fromEntries(
      teams.map((team) => [
        team.id,
        {
          access: team.access,
          configVersion: configVersionOf(team.access),
          default: team.default,
          grants: Object.fromEntries(team.grants),
        },
      ]),
    ),
  };
  // 参照の整合（重なり、readonly の有無、default など）は、Worker と同じ検証で見る
  parseTeamsBundle(bundle);
  return { bundle, warnings };
}

// ---- 書き出し ----

const LINE_WIDTH = 100;

/** 追跡する生成物の例が整形の検査を通るように、短い値の配列は 1 行にする。 */
function render(value: unknown, indent: string, prefix: number): string {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    const line = `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
    if (
      value.every((v) => typeof v !== "object") &&
      indent.length + prefix + line.length < LINE_WIDTH
    )
      return line;
    return `[\n${value.map((v) => inner + render(v, inner, 0)).join(",\n")}\n${indent}]`;
  }
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const entries = Object.entries(value);
  if (entries.length === 0) return "{}";
  const body = entries.map(([k, v]) => {
    const key = `${JSON.stringify(k)}: `;
    return inner + key + render(v, inner, key.length);
  });
  return `{\n${body.join(",\n")}\n${indent}}`;
}

export const serializeTeamsBundle = (bundle: TeamsBundle): string => `${render(bundle, "", 0)}\n`;
