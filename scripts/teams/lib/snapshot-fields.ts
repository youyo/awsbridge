// teams:collect が保存する項目の一覧。ここに書いた項目だけを snapshot に残し、ほかの値（スタックの Outputs、
// 関係の無いスタックのパラメーター、バインディングの値、作った人の email、タグなど）は保存しない。
// 検査（A・C・W）が読む項目を増やすときは、ここにも足す。足し忘れた項目は「無い」になり、検査は FAIL になる。
// 形が分からない値は null にして、検査が「形が分からない」と判断できるようにする。
import { isEmailStackKeys, isTeamStackKeys } from "./aws-checks";

type Trim = (value: unknown) => unknown;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 値をそのまま残す。 */
const keep: Trim = (value) => value;

/** 一覧にある項目だけを残す。無い項目は無いままにする。 */
const fields =
  (spec: Record<string, Trim>): Trim =>
  (value) => {
    if (value === undefined) return undefined;
    if (!isObject(value)) return null;
    return Object.fromEntries(
      Object.entries(spec)
        .filter(([name]) => Object.hasOwn(value, name))
        .map(([name, trim]) => [name, trim(value[name])]),
    );
  };

const each =
  (trim: Trim): Trim =>
  (value) => {
    if (value === undefined) return undefined;
    return Array.isArray(value) ? value.map(trim) : null;
  };

/** 名前が鍵のオブジェクトの、値のそれぞれ。 */
const eachValue =
  (trim: Trim): Trim =>
  (value) => {
    if (value === undefined) return undefined;
    if (!isObject(value)) return null;
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, trim(v)]));
  };

/** 応答が途中で切れていることを示す項目。検査が見るので落とさない。 */
const PAGING = { Marker: keep, NextToken: keep, IsTruncated: keep };

// ---- AWS ----

const role = fields({
  RoleName: keep,
  Arn: keep,
  AssumeRolePolicyDocument: keep,
  RolePolicyList: each(fields({ PolicyName: keep, PolicyDocument: keep })),
  AttachedManagedPolicies: each(fields({ PolicyArn: keep })),
});

/** チーム方式のスタックのパラメーター（テンプレートのものすべて）。 */
export const TEAM_STACK_PARAMETERS = [
  "CloudflareAccountId",
  "McpWorkerId",
  "ReadOnlyAudience",
  "AllowedSourceIdentities",
  "ReadOnlyAllowedTeams",
  "EnablePowerUser",
  "PowerUserAudience",
  "PowerUserAllowedTeams",
  "PowerUserPassableEcsTaskRoleArns",
  "PowerUserPassableBedrockServiceRoleArns",
  "RolePath",
  "RelayRoleName",
  "ReadOnlyTeamRoleName",
  "PowerUserTeamRoleName",
  "EmailStackExists",
  "EmailStackName",
  "EmailReadOnlyRoleName",
  "EmailDebugRoleName",
  "EmailIssuerHost",
  "StackSetName",
  "RelayStop",
  "RevokeIssuedBefore",
];
/** email 方式のスタックのパラメーターのうち、検査が読むもの。 */
const EMAIL_STACK_PARAMETERS = ["IssuerHost", "AllowedSubjects", "DebugAllowedSubjects"];

/** スタックの種類は、検査と同じくパラメーターの名前で見分ける。どちらでもなければ 1 つも残さない。 */
const stackParameters: Trim = (value) => {
  if (value === undefined) return undefined;
  const parameters = fieldsOfParameters([value].flat());
  if (!parameters) return null;
  const names = parameters.map((p) => p.ParameterKey);
  const allowed = [
    ...(isTeamStackKeys(names) ? TEAM_STACK_PARAMETERS : []),
    ...(isEmailStackKeys(names) ? EMAIL_STACK_PARAMETERS : []),
  ];
  return parameters.filter((p) => allowed.includes(p.ParameterKey));
};

/** 名前と値だけにしたパラメーター。1 つでも形が分からなければ undefined。 */
function fieldsOfParameters(
  values: unknown[],
): { ParameterKey: string; ParameterValue: string }[] | undefined {
  const parameters = values.map((v) => {
    if (!isObject(v)) return undefined;
    const { ParameterKey, ParameterValue } = v;
    return typeof ParameterKey === "string" && typeof ParameterValue === "string"
      ? { ParameterKey, ParameterValue }
      : undefined;
  });
  return parameters.every((p) => p !== undefined) ? parameters : undefined;
}

export const trimAws = fields({
  authorizationDetails: fields({ ...PAGING, RoleDetailList: each(role) }),
  providerList: fields({ ...PAGING, OpenIDConnectProviderList: each(fields({ Arn: keep })) }),
  providers: eachValue(fields({ ...PAGING, Url: keep, ClientIDList: keep })),
  roleDetails: eachValue(
    fields({ Role: fields({ MaxSessionDuration: keep, PermissionsBoundary: keep }) }),
  ),
  stacks: eachValue(
    fields({
      ...PAGING,
      Stacks: each(
        fields({ StackId: keep, StackName: keep, StackStatus: keep, Parameters: stackParameters }),
      ),
    }),
  ),
}) as (body: Record<string, unknown>) => Record<string, unknown>;

// ---- Cloudflare ----

export const trimAccess = fields({
  accountId: keep,
  apps: each(
    fields({
      id: keep,
      aud: keep,
      domain: keep,
      self_hosted_domains: keep,
      destinations: each(fields({ type: keep, uri: keep })),
      policies: each(fields({ id: keep })),
    }),
  ),
  policies: eachValue(
    // 規則は、知らない形を検査が拒めるように、そのまま残す
    fields({
      id: keep,
      decision: keep,
      include: keep,
      exclude: keep,
      require: keep,
      app_count: keep,
    }),
  ),
}) as (body: Record<string, unknown>) => Record<string, unknown>;

export const trimWorker = fields({
  accountId: keep,
  scriptName: keep,
  worker: fields({ id: keep }),
  deployments: fields({
    deployments: each(fields({ versions: each(fields({ version_id: keep })) })),
  }),
  versions: eachValue(
    fields({
      resources: fields({
        // 種類によらず、値（text・json など）は残さない
        bindings: each(
          fields({
            type: keep,
            name: keep,
            audience: keep,
            alg: keep,
            class_name: keep,
            script_name: keep,
          }),
        ),
      }),
    }),
  ),
}) as (body: Record<string, unknown>) => Record<string, unknown>;
