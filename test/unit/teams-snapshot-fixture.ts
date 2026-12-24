// 実状態の検査（A・C・W）の試験で使う、固定の snapshot。
// 「実際の状態」は、例の設定から作ったパラメーターで本物のテンプレートを展開して作る（期待値の作り方とは別の道）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTeamsBundle,
  readTeamsSources,
  type TeamsSources,
} from "../../scripts/teams/lib/build";
import {
  accountTeams,
  derivedParameters,
  generatedPolicies,
  relayValues,
} from "../../scripts/teams/lib/static-checks";
import { loadTeamTemplate, renderTeamTemplate } from "../../scripts/teams/lib/template";

// biome-ignore lint/suspicious/noExplicitAny: 試験で形を壊すために緩く扱う
export type Any = any;

const root = new URL("../../", import.meta.url).pathname;
export const EXAMPLE_DIR = join(root, "config/teams.example");
const TEMPLATE = loadTeamTemplate(
  readFileSync(join(root, "infra/aws/awsbridge-team.yaml"), "utf8"),
);

export const sources = (): TeamsSources => structuredClone(readTeamsSources(EXAMPLE_DIR));
const BASE = readTeamsSources(EXAMPLE_DIR) as Any;

export const ACCOUNT_IDS: Record<string, string> = {
  "prod-app": BASE.accounts["prod-app"].accountId,
  "stg-web": BASE.accounts["stg-web"].accountId,
};
export const CF_ACCOUNT = BASE.relay.cloudflareAccountId as string;
export const CF_HOST = `oidc.cloudflare.com/accounts/${CF_ACCOUNT}`;
export const EMAIL_HOST = "awsbridge-oidc.example.com";
export const EMAIL_STACK = "awsbridge-email";
export const TEAM_STACK = "awsbridge-team";
export const PROVIDER = (alias: string, host = CF_HOST) =>
  `arn:aws:iam::${ACCOUNT_IDS[alias]}:oidc-provider/${host}`;
export const ROLE = (alias: string, name: string, path = "awsbridge/") =>
  `arn:aws:iam::${ACCOUNT_IDS[alias]}:role/${path}${name}`;

const EMAIL_PARAMETERS = {
  EmailStackExists: "true",
  EmailStackName: EMAIL_STACK,
  EmailReadOnlyRoleName: "FederatedAwsBridgeMcpViewer",
  EmailDebugRoleName: "FederatedAwsBridgeMcpDebugger",
  EmailIssuerHost: EMAIL_HOST,
};

/** 例の設定どおりの、チームのスタックのパラメーター。prod-app には email 方式のスタックがある。 */
export function stackParameters(alias: string): Record<string, string> {
  const s = sources();
  const { bundle } = buildTeamsBundle(s);
  const teams = accountTeams(s).get(alias);
  if (!teams) throw new Error("fixture: account");
  return {
    ...derivedParameters(
      relayValues(s.relay),
      teams,
      generatedPolicies(bundle).filter((p) => p.alias === alias),
    ),
    ...(alias === "prod-app" ? EMAIL_PARAMETERS : {}),
  };
}

const parameterList = (parameters: Record<string, string>) =>
  Object.entries(parameters).map(([ParameterKey, ParameterValue]) => ({
    ParameterKey,
    ParameterValue,
  }));

/** `aws cloudformation --parameters file://` のファイルの中身。 */
export const parameterFile = (parameters: Record<string, string>): string =>
  JSON.stringify(parameterList(parameters));

const stackOf = (alias: string, name: string, parameters: Record<string, string>) => ({
  StackId: `arn:aws:cloudformation:us-east-1:${ACCOUNT_IDS[alias]}:stack/${name}/00000000-0000-4000-8000-000000000001`,
  StackName: name,
  StackStatus: "CREATE_COMPLETE",
  Parameters: parameterList(parameters),
});

export const emailRole = (alias: string, name: string, subjects: string[]) => ({
  Path: "/",
  RoleName: name,
  Arn: ROLE(alias, name, ""),
  AssumeRolePolicyDocument: {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Federated: PROVIDER(alias, EMAIL_HOST) },
        Action: "sts:AssumeRoleWithWebIdentity",
        Condition: {
          StringEquals: { [`${EMAIL_HOST}:aud`]: "awsbridge" },
          StringLike: { [`${EMAIL_HOST}:sub`]: subjects },
        },
      },
    ],
  },
  RolePolicyList: [],
  AttachedManagedPolicies: [
    { PolicyName: "ReadOnlyAccess", PolicyArn: "arn:aws:iam::aws:policy/ReadOnlyAccess" },
  ],
});

/** 1 アカウント分の AWS の snapshot（aws CLI の出力の形）。 */
export function awsSnapshot(alias: string, override: Record<string, string> = {}): Any {
  const parameters = { ...stackParameters(alias), ...override };
  const rendered = renderTeamTemplate(TEMPLATE, parameters, {
    partition: "aws",
    accountId: ACCOUNT_IDS[alias] as string,
    stackName: TEAM_STACK,
  });
  const resources = Object.values(rendered.resources);
  const roles: Any[] = resources
    .filter((r) => r.type === "AWS::IAM::Role")
    .map((r) => ({
      Path: r.properties.Path,
      RoleName: r.properties.RoleName,
      Arn: ROLE(alias, r.properties.RoleName, r.properties.Path.slice(1)),
      AssumeRolePolicyDocument: r.properties.AssumeRolePolicyDocument,
      RolePolicyList: (r.properties.Policies ?? []).map((p: Any) => ({ ...p })),
      AttachedManagedPolicies: (r.properties.ManagedPolicyArns ?? []).map((arn: string) => ({
        PolicyName: arn.split("/").at(-1),
        PolicyArn: arn,
      })),
    }));
  for (const r of resources.filter((x) => x.type === "AWS::IAM::RolePolicy"))
    roles
      .find((role) => role.RoleName === r.properties.RoleName)
      .RolePolicyList.push({
        PolicyName: r.properties.PolicyName,
        PolicyDocument: r.properties.PolicyDocument,
      });
  const maxSession = Object.fromEntries(
    roles.map((role) => [
      role.RoleName,
      { Role: { RoleName: role.RoleName, Arn: role.Arn, MaxSessionDuration: 3600 } },
    ]),
  );
  const providers: Record<string, Any> = {};
  for (const r of resources.filter((x) => x.type === "AWS::IAM::OIDCProvider"))
    providers[PROVIDER(alias)] = {
      Url: String(r.properties.Url).replace("https://", ""),
      ClientIDList: r.properties.ClientIdList,
    };
  const stacks = [stackOf(alias, TEAM_STACK, rendered.parameters)];
  if (alias === "prod-app") {
    providers[PROVIDER(alias, EMAIL_HOST)] = { Url: EMAIL_HOST, ClientIDList: ["awsbridge"] };
    roles.push(
      emailRole(alias, "FederatedAwsBridgeMcpViewer", ["*@example.com"]),
      emailRole(alias, "FederatedAwsBridgeMcpDebugger", ["admin@example.com"]),
    );
    stacks.push(
      stackOf(alias, EMAIL_STACK, {
        IssuerHost: EMAIL_HOST,
        Audience: "awsbridge",
        AllowedSubjects: "*@example.com",
        DebugAllowedSubjects: "admin@example.com",
      }),
    );
  }
  return {
    snapshot: "awsbridge-teams",
    kind: "aws",
    formatVersion: 1,
    authorizationDetails: { RoleDetailList: roles },
    providerList: {
      OpenIDConnectProviderList: Object.keys(providers).map((Arn) => ({ Arn })),
    },
    providers,
    roleDetails: maxSession,
    stacks: { default: { Stacks: stacks } },
  };
}

export const MEMBERS: Record<string, string[]> = {
  "team-a": ["alice@example.com", "bob@example.com"],
  "team-b": ["carol@example.com"],
};

export function accessSnapshot(members: Record<string, string[]> = MEMBERS): Any {
  const teams = Object.entries<Any>(BASE.teams.teams);
  return {
    snapshot: "awsbridge-teams",
    kind: "access",
    formatVersion: 1,
    accountId: CF_ACCOUNT,
    apps: teams.map(([id, team]) => ({
      id: team.access.appId,
      aud: team.access.aud,
      type: "self_hosted",
      name: `mcp-${id}`,
      domain: `mcp.example.com/t/${id}/`,
      destinations: [{ type: "public", uri: `mcp.example.com/t/${id}/` }],
      policies: [{ id: team.access.policyId }],
    })),
    policies: Object.fromEntries(
      teams.map(([id, team]) => [
        team.access.policyId,
        {
          id: team.access.policyId,
          decision: "allow",
          include: (members[id] ?? []).map((email) => ({ email: { email } })),
          exclude: [],
          require: [],
          app_count: 1,
          reusable: true,
        },
      ]),
    ),
  };
}

export const workerBindings = (): Any[] => [
  {
    type: "oidc_token",
    name: "RELAY_TOKEN_READONLY",
    audience: "awsbridge-relay-readonly",
    alg: "ES256",
  },
  {
    type: "oidc_token",
    name: "RELAY_TOKEN_POWERUSER",
    audience: "awsbridge-relay-poweruser",
    alg: "ES256",
  },
  { type: "durable_object_namespace", name: "TEAM_MEMBERSHIP", class_name: "TeamMembership" },
  { type: "durable_object_namespace", name: "ACCOUNT_LIMIT", class_name: "AccountLimit" },
  { type: "secret_text", name: "ACCESS_POLICY_READ_TOKEN" },
  { type: "secret_text", name: "ACCESS_TEAM_DOMAIN" },
];

export function workerSnapshot(): Any {
  return {
    snapshot: "awsbridge-teams",
    kind: "worker",
    formatVersion: 1,
    accountId: CF_ACCOUNT,
    scriptName: "awsbridge-team",
    worker: { id: BASE.relay.workerId, name: "awsbridge-team" },
    deployments: { deployments: [{ versions: [{ version_id: "v1", percentage: 100 }] }] },
    versions: { v1: { id: "v1", resources: { bindings: workerBindings() } } },
  };
}

export interface Snapshot {
  aws: Record<string, Any>;
  access: Record<string, Any>;
  worker: Any;
}

export const snapshot = (): Snapshot => ({
  aws: { "prod-app": awsSnapshot("prod-app"), "stg-web": awsSnapshot("stg-web") },
  access: { [CF_ACCOUNT]: accessSnapshot() },
  worker: workerSnapshot(),
});

export const roleOf = (s: Snapshot, alias: string, name: string): Any =>
  s.aws[alias].authorizationDetails.RoleDetailList.find((r: Any) => r.RoleName === name);

export const inlineOf = (role: Any, policy: string): Any =>
  role.RolePolicyList.find((p: Any) => p.PolicyName === policy)?.PolicyDocument;

export const statementOf = (role: Any, policy: string, sid: string): Any =>
  inlineOf(role, policy).Statement.find((s: Any) => s.Sid === sid);

const tmpDirs: string[] = [];
export function cleanup(): void {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
}
export function tmp(prefix = "awsbridge-teams-snapshot-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** snapshot を、teams:collect が保存する形のディレクトリに書く。 */
export function writeSnapshot(s: Snapshot, dir = tmp()): string {
  for (const section of ["aws", "access", "worker"])
    mkdirSync(join(dir, section), { recursive: true });
  const put = (path: string, value: unknown) =>
    writeFileSync(join(dir, path), JSON.stringify(value));
  for (const [alias, value] of Object.entries(s.aws)) put(`aws/${alias}.json`, value);
  for (const [id, value] of Object.entries(s.access)) put(`access/${id}.json`, value);
  if (s.worker !== undefined) put("worker/worker.json", s.worker);
  return dir;
}
