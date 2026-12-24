// 期待値（expected-iam）とテンプレートの展開器を、テスト用の評価器（cfn.ts）でテンプレートを展開した結果と突き合わせる。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DENIED_ACTIONS } from "../../scripts/teams/lib/build";
import { expectedIam, iamSettings, SEVEN_DENY_ACTIONS } from "../../scripts/teams/lib/expected-iam";
import {
  loadTeamTemplate,
  renderTeamTemplate,
  TemplateError,
} from "../../scripts/teams/lib/template";
import { type Json, loadTemplate, type Rendered, renderTemplate, TEAM_TEMPLATE_PATH } from "./cfn";

const tpl = loadTemplate(TEAM_TEMPLATE_PATH);
const mine = loadTeamTemplate(readFileSync(TEAM_TEMPLATE_PATH, "utf8"));
const ACCOUNT = "111122223333";
const STACK = "awsbridge-team";

const BASE: Record<string, string> = {
  CloudflareAccountId: "0123456789abcdef0123456789abcdef",
  McpWorkerId: "worker-id-0001",
  ReadOnlyAudience: "aud-for-readonly",
  AllowedSourceIdentities: "*@example.com,*@example.org",
  ReadOnlyAllowedTeams: "team-a,team-b",
  RolePath: "org/awsbridge",
  RelayRoleName: "relay-role",
  ReadOnlyTeamRoleName: "team-ro-role",
  PowerUserTeamRoleName: "team-pu-role",
  EmailStackExists: "false",
};
const POWER = {
  EnablePowerUser: "true",
  PowerUserAudience: "aud-for-poweruser",
  PowerUserAllowedTeams: "team-b,team-c",
};
const ECS = {
  PowerUserPassableEcsTaskRoleArns: `arn:aws:iam::${ACCOUNT}:role/ecs-task-a,arn:aws:iam::${ACCOUNT}:role/app/ecs-task-b`,
};
const BEDROCK = {
  PowerUserPassableBedrockServiceRoleArns: `arn:aws:iam::${ACCOUNT}:role/bedrock-job`,
};
const EMAIL = {
  EmailStackExists: "true",
  EmailStackName: "awsbridge-email",
  EmailReadOnlyRoleName: "EmailViewer",
  EmailDebugRoleName: "EmailDebugger",
  EmailIssuerHost: "oidc.example.com",
};

const COMBINATIONS = [false, true].flatMap((power) =>
  ["none", "readonly", "poweruser", "chain"].flatMap((stop) =>
    ["", "2026-01-02T03:04:05Z"].flatMap((revoke) =>
      [{}, EMAIL].flatMap((email) =>
        ["", "awsbridge-set"].flatMap((stackSet) =>
          [{}, ECS, BEDROCK, { ...ECS, ...BEDROCK }].map((pass) => ({
            ...BASE,
            ...(power ? POWER : {}),
            ...email,
            ...pass,
            RelayStop: stop,
            RevokeIssuedBefore: revoke,
            StackSetName: stackSet,
          })),
        ),
      ),
    ),
  ),
);

/** テスト用の評価器の結果を、期待値と同じ形にする。 */
function iamOf(r: Rendered) {
  const roleOf = (id: string) => {
    const role = r.resources[id];
    if (!role) return undefined;
    const p = role.Properties;
    const inline: Record<string, Json> = {};
    for (const x of p.Policies ?? []) inline[x.PolicyName] = x.PolicyDocument;
    for (const x of Object.values(r.resources))
      if (x.Type === "AWS::IAM::RolePolicy" && x.Properties.RoleName === p.RoleName) {
        expect(inline[x.Properties.PolicyName]).toBeUndefined();
        inline[x.Properties.PolicyName] = x.Properties.PolicyDocument;
      }
    return {
      name: p.RoleName,
      path: p.Path,
      maxSessionDuration: Number(p.MaxSessionDuration),
      trust: p.AssumeRolePolicyDocument,
      managedPolicyArns: p.ManagedPolicyArns ?? [],
      inline,
    };
  };
  const provider = r.resources.CloudflareOidcProvider?.Properties;
  const poweruser = roleOf("PowerUserTeamRole");
  return {
    ...(provider ? { provider: { url: provider.Url, clientIds: provider.ClientIdList } } : {}),
    roles: {
      relay: roleOf("RelayRole"),
      readonly: roleOf("ReadOnlyTeamRole"),
      ...(poweruser ? { poweruser } : {}),
    },
  };
}

describe("expectedIam", () => {
  it.each(["aws", "aws-cn"])(
    "パーティション %s: どの条件の組み合わせでも、テンプレートの展開と一致する",
    (partition) => {
      expect(COMBINATIONS).toHaveLength(256);
      for (const params of COMBINATIONS) {
        const ctx = { partition, accountId: ACCOUNT, stackName: STACK };
        const rendered = renderTemplate(tpl, params, {
          account: ACCOUNT,
          stackName: STACK,
          partition,
        });
        const effective = renderTeamTemplate(mine, params, ctx).parameters;
        expect(expectedIam(iamSettings(effective, ctx)), JSON.stringify(params)).toStrictEqual(
          iamOf(rendered),
        );
      }
    },
  );

  it("ロール名・パス・値が既定のままでも一致する", () => {
    const named = ["RolePath", "RelayRoleName", "ReadOnlyTeamRoleName", "PowerUserTeamRoleName"];
    const rest = Object.fromEntries(Object.entries(BASE).filter(([k]) => !named.includes(k)));
    const ctx = { partition: "aws", accountId: ACCOUNT, stackName: STACK };
    const params = { ...rest, ...POWER };
    const effective = renderTeamTemplate(mine, params, ctx).parameters;
    expect(expectedIam(iamSettings(effective, ctx))).toStrictEqual(
      iamOf(renderTemplate(tpl, params, { account: ACCOUNT, stackName: STACK })),
    );
  });

  it("底の Deny を置かない指定では、そのポリシーだけが無い", () => {
    const ctx = { partition: "aws", accountId: ACCOUNT, stackName: STACK };
    const effective = renderTeamTemplate(mine, { ...BASE, ...POWER }, ctx).parameters;
    const settings = iamSettings(effective, ctx);
    const without = expectedIam({ ...settings, floorDenies: false });
    expect(Object.keys(without.roles.poweruser?.inline ?? {})).toEqual(["AwsbridgeDenies"]);
  });

  it("7 つの Deny の Action の和が、ビルドが用途に書かせない一覧と一致する", () => {
    expect(Object.values(SEVEN_DENY_ACTIONS).flat().sort()).toEqual([...DENIED_ACTIONS].sort());
  });
});

describe("renderTeamTemplate", () => {
  const ctx = { partition: "aws", accountId: ACCOUNT, stackName: STACK };

  it.each([
    ["未知のパラメーター", { ...BASE, Unknown: "x" }],
    ["必須のパラメーターが無い", { CloudflareAccountId: BASE.CloudflareAccountId as string }],
    ["許さない値", { ...BASE, RelayStop: "all" }],
    ["パターンに合わない", { ...BASE, ReadOnlyAllowedTeams: "Team A" }],
    ["長すぎる", { ...BASE, ...POWER, PowerUserPassableEcsTaskRoleArns: "a".repeat(900) }],
    ["Rules", { ...BASE, EnablePowerUser: "true" }],
  ] as [string, Record<string, string>][])("%s は TemplateError", (_, params) => {
    expect(() => renderTeamTemplate(mine, params, ctx)).toThrow(TemplateError);
  });

  it("エラーにパラメーターの値を出さない", () => {
    expect(() =>
      renderTeamTemplate(mine, { ...BASE, EmailReadOnlyRoleName: "secret value" }, ctx),
    ).toThrow(/^(?!.*secret).*$/);
  });

  it("知らない組み込み関数は、黙って通さずに失敗する", () => {
    const broken = structuredClone(mine) as Json;
    broken.Resources.RelayRole.Properties.RoleName = { "Fn::ImportValue": "x" };
    expect(() => renderTeamTemplate(broken, BASE, ctx)).toThrow(TemplateError);
  });

  it("短い形のタグや重複した鍵がある YAML は読まない", () => {
    expect(() => loadTeamTemplate("Resources:\n  A: !Sub x\n")).toThrow(TemplateError);
    expect(() => loadTeamTemplate("Resources: {}\nResources: {}\n")).toThrow(TemplateError);
  });
});
