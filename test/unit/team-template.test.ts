import { describe, expect, it } from "vitest";
import {
  type IamRequest,
  type Json,
  loadTemplate,
  matchingStatements,
  type Rendered,
  renderTemplate,
  TEAM_TEMPLATE_PATH,
  TemplateInputError,
} from "./cfn";

const tpl = loadTemplate(TEAM_TEMPLATE_PATH);

const ACCOUNT = "111122223333";
const STACK = "awsbridge-team";
const CF_ACCOUNT = "0123456789abcdef0123456789abcdef";
const ISSUER = `oidc.cloudflare.com/accounts/${CF_ACCOUNT}`;
const AUD_KEY = `${ISSUER}:aud`;
const SUB_KEY = `${ISSUER}:sub`;
const AUD = { readonly: "aud-for-readonly", poweruser: "aud-for-poweruser" };
const IAM = `arn:aws:iam::${ACCOUNT}`;
const RELAY_ARN = `${IAM}:role/awsbridge/relay-role`;
const ROLE_ARN = {
  readonly: `${IAM}:role/awsbridge/team-ro-role`,
  poweruser: `${IAM}:role/awsbridge/team-pu-role`,
};
const PROVIDER_ARN = `${IAM}:oidc-provider/${ISSUER}`;
const MCP = "aws-mcp.amazonaws.com";

type Kind = "readonly" | "poweruser";
const KINDS: Kind[] = ["readonly", "poweruser"];
const ROLE_ID = { readonly: "ReadOnlyTeamRole", poweruser: "PowerUserTeamRole" };
const STOP_POLICY = "AwsbridgeRelayStop";
const REVOKE_POLICY = "AwsbridgeRevokeIssuedBefore";

const BASE: Record<string, string> = {
  CloudflareAccountId: CF_ACCOUNT,
  McpWorkerId: "worker-id-0001",
  ReadOnlyAudience: AUD.readonly,
  AllowedSourceIdentities: "*@example.com,*@example.org",
  ReadOnlyAllowedTeams: "team-a,team-b",
  RelayRoleName: "relay-role",
  ReadOnlyTeamRoleName: "team-ro-role",
  PowerUserTeamRoleName: "team-pu-role",
  EmailStackExists: "false",
};
const POWER = {
  EnablePowerUser: "true",
  PowerUserAudience: AUD.poweruser,
  PowerUserAllowedTeams: "team-b,team-c",
};
const PASSABLE = {
  PowerUserPassableEcsTaskRoleArns: `${IAM}:role/ecs-task-a,${IAM}:role/app/ecs-task-b`,
  PowerUserPassableBedrockServiceRoleArns: `${IAM}:role/bedrock-job`,
};
const PASS_POLICY = "AwsbridgePassRole";
const FLOOR_POLICY = "AwsbridgeFloorDenies";
const EMAIL = {
  EmailStackExists: "true",
  EmailStackName: "awsbridge-email",
  EmailReadOnlyRoleName: "EmailViewer",
  EmailDebugRoleName: "EmailDebugger",
  EmailIssuerHost: "oidc.example.com",
};
const CUTOFF = "2026-01-02T03:04:05Z";
const STOPS = ["none", "readonly", "poweruser", "chain"] as const;

const render = (extra: Record<string, string> = {}, partition?: string) =>
  renderTemplate(tpl, { ...BASE, ...extra }, { account: ACCOUNT, stackName: STACK, partition });

/** 条件の全部の組み合わせ。 */
const COMBINATIONS = [false, true].flatMap((power) =>
  STOPS.flatMap((stop) =>
    ["", CUTOFF].flatMap((revoke) =>
      [false, true].flatMap((email) =>
        ["", "awsbridge-set"].flatMap((stackSet) =>
          [false, true].map((pass) => ({ power, stop, revoke, email, stackSet, pass })),
        ),
      ),
    ),
  ),
);
type Combination = (typeof COMBINATIONS)[number];
const paramsOf = (c: Combination) => ({
  ...(c.power ? POWER : {}),
  ...(c.email ? EMAIL : {}),
  ...(c.pass ? PASSABLE : {}),
  RelayStop: c.stop,
  RevokeIssuedBefore: c.revoke,
  StackSetName: c.stackSet,
});
function forEachCombination(check: (r: Rendered, c: Combination, label: string) => void) {
  expect(COMBINATIONS).toHaveLength(128);
  for (const c of COMBINATIONS) check(render(paramsOf(c)), c, JSON.stringify(c));
}

/** ロールに載るインラインポリシー（Role の Policies と、条件つきの RolePolicy）。 */
function inlinePolicies(r: Rendered, roleId: string): Record<string, Json> {
  const role = r.resources[roleId];
  if (!role) return {};
  const out: Record<string, Json> = {};
  for (const p of role.Properties.Policies) out[p.PolicyName] = p.PolicyDocument;
  for (const x of Object.values(r.resources))
    if (x.Type === "AWS::IAM::RolePolicy" && x.Properties.RoleName === role.Properties.RoleName) {
      expect(out[x.Properties.PolicyName], "ポリシーの名前が重なる").toBeUndefined();
      out[x.Properties.PolicyName] = x.Properties.PolicyDocument;
    }
  return out;
}
const statementsOf = (r: Rendered, roleId: string): Json[] =>
  Object.values(inlinePolicies(r, roleId)).flatMap((d) => d.Statement);
const trustOf = (r: Rendered, roleId: string): Json[] =>
  r.resources[roleId]?.Properties.AssumeRolePolicyDocument.Statement;
const bySid = (statements: Json[], sid: string) => {
  const found = statements.filter((s) => s.Sid === sid);
  expect(found, sid).toHaveLength(1);
  return found[0];
};
const asList = (v: Json): string[] => (Array.isArray(v) ? v : [v]);
const sorted = (v: Json) => [...asList(v)].sort();
const kindsOf = (c: { power: boolean }): Kind[] => (c.power ? KINDS : ["readonly"]);
const stoppedKinds = (c: Combination) =>
  kindsOf(c).filter((k) => c.stop === "chain" || c.stop === k);

/** 空白を除いた文字数（IAM の上限の数え方）。 */
const size = (doc: Json) => JSON.stringify(doc).length;

/** 7 つの Deny の期待値。Resource の無い 2 つは自己保護の対象で、別に確かめる。 */
const SEVEN_DENIES: Record<string, Json> = {
  DenyOutsideAwsMcp: {
    NotAction: ["sts:GetScopedCredentials"],
    Resource: "*",
    Condition: { StringNotEquals: { "aws:CalledViaAWSMCP": "aws-mcp.amazonaws.com" } },
  },
  DenyAwsbridgeIamWrite: { NotAction: ["iam:Get*", "iam:List*"] },
  DenyAwsbridgeStackWrite: {
    NotAction: [
      "cloudformation:Describe*",
      "cloudformation:Get*",
      "cloudformation:List*",
      "cloudformation:Detect*",
    ],
  },
  DenyTrailTamper: {
    Action: [
      "cloudtrail:StopLogging",
      "cloudtrail:DeleteTrail",
      "cloudtrail:UpdateTrail",
      "cloudtrail:PutEventSelectors",
      "cloudtrail:DeleteEventDataStore",
      "cloudtrail:UpdateEventDataStore",
      "cloudtrail:StopEventDataStoreIngestion",
    ],
    Resource: "*",
  },
  DenyRoleChaining: {
    Action: [
      "sts:AssumeRole",
      "sts:AssumeRoleWithWebIdentity",
      "sts:AssumeRoleWithSAML",
      "sts:AssumeRoot",
      "sts:GetFederationToken",
      "sts:GetSessionToken",
      "sts:GetWebIdentityToken",
    ],
    Resource: "*",
  },
  DenyIdentityCreation: {
    Action: [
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
    ],
    Resource: "*",
  },
  DenySsmParameterRead: {
    Action: [
      "ssm:GetParameter",
      "ssm:GetParameters",
      "ssm:GetParametersByPath",
      "ssm:GetParameterHistory",
      "ssm:PutResourcePolicy",
      "ssm:DeleteResourcePolicy",
    ],
    Resource: "*",
  },
  DenySecretsManagerRead: {
    Action: [
      "secretsmanager:GetSecretValue",
      "secretsmanager:BatchGetSecretValue",
      "secretsmanager:PutResourcePolicy",
      "secretsmanager:DeleteResourcePolicy",
      "secretsmanager:AssociateCrossAccountReplica",
    ],
    Resource: "*",
  },
  DenyIrreversiblePurchase: {
    Action: [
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
    ],
    Resource: "*",
  },
  DenyKmsKeyDestroyAndPolicy: {
    Action: [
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
    ],
    Resource: "*",
  },
  DenySecretWriteDelete: {
    Action: [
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
    ],
    Resource: "*",
  },
  DenySsmParameterTagChange: {
    Action: ["ssm:AddTagsToResource", "ssm:RemoveTagsFromResource"],
    Resource: "arn:aws:ssm:*:111122223333:parameter/*",
  },
};

const isDenied = (statements: Json[], req: IamRequest) =>
  matchingStatements(statements, req).some((s) => s.Effect === "Deny");
const isAllowed = (statements: Json[], req: IamRequest) =>
  !isDenied(statements, req) &&
  matchingStatements(statements, req).some((s) => s.Effect === "Allow");

const ASSUME_ACTIONS = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"];

/** 1 段目: JWT で中継ロールを引き受けられるか（プロバイダーの ClientIdList と信頼ポリシー）。 */
function canEnterRelay(r: Rendered, jwt: { aud: string; sub?: string }) {
  const provider = r.resources.CloudflareOidcProvider;
  if (!provider?.Properties.ClientIdList.includes(jwt.aud)) return false;
  return isAllowed(trustOf(r, "RelayRole"), {
    action: "sts:AssumeRoleWithWebIdentity",
    resource: "",
    context: { [AUD_KEY]: jwt.aud, [SUB_KEY]: jwt.sub ?? "worker:worker-id-0001" },
  });
}

/**
 * 2 段目: 中継のセッションがチーム用ロールを引き受けられるか。同じアカウントなので、
 * 信頼ポリシーの許可だけで通り、中継ロール側は明示の Deny だけを見る。
 */
function canAssumeTeamRole(
  r: Rendered,
  aud: string | undefined,
  kind: Kind,
  change: Record<string, string | string[] | undefined> = {},
) {
  const trust = trustOf(r, ROLE_ID[kind]);
  if (!trust || trust.some((s) => s.Principal.AWS !== RELAY_ARN)) return false;
  const context = Object.fromEntries(
    Object.entries({
      [AUD_KEY]: aud,
      "aws:RequestTag/awsbridge_team": "team-b",
      "aws:TagKeys": ["awsbridge_team"],
      "sts:SourceIdentity": "user@example.com",
      "sts:RoleSessionName": "awsbridge-team-b-0001",
      "aws:TokenIssueTime": "2026-06-01T00:00:00Z",
      ...change,
    }).filter(([, v]) => v !== undefined),
  ) as Record<string, string | string[]>;
  return ASSUME_ACTIONS.every((action) => {
    const req = { action, resource: ROLE_ARN[kind], context };
    return isAllowed(trust, req) && !isDenied(statementsOf(r, "RelayRole"), req);
  });
}

describe("置くリソース", () => {
  it("既定は、プロバイダー・中継ロール・readonly のチーム用ロールだけ", () => {
    expect(Object.keys(render().resources).sort()).toEqual([
      "CloudflareOidcProvider",
      "ReadOnlyTeamRole",
      "RelayRole",
    ]);
  });

  it("EnablePowerUser を有効にすると poweruser のチーム用ロールと底の Deny だけが増える", () => {
    expect(Object.keys(render(POWER).resources).sort()).toEqual([
      "CloudflareOidcProvider",
      "PowerUserFloorDeniesPolicy",
      "PowerUserTeamRole",
      "ReadOnlyTeamRole",
      "RelayRole",
    ]);
  });

  it("ロールは専用のパスの下に置き、期間は 3600 秒、管理ポリシーは種類どおり", () => {
    const { resources } = render(POWER, "aws-cn");
    for (const id of ["RelayRole", "ReadOnlyTeamRole", "PowerUserTeamRole"]) {
      expect(resources[id]?.Properties.Path, id).toBe("/awsbridge/");
      expect(Number(resources[id]?.Properties.MaxSessionDuration), id).toBe(3600);
    }
    expect(resources.RelayRole?.Properties.ManagedPolicyArns).toBeUndefined();
    expect(resources.ReadOnlyTeamRole?.Properties.ManagedPolicyArns).toEqual([
      "arn:aws-cn:iam::aws:policy/ReadOnlyAccess",
    ]);
    expect(resources.PowerUserTeamRole?.Properties.ManagedPolicyArns).toEqual([
      "arn:aws-cn:iam::aws:policy/PowerUserAccess",
    ]);
  });

  it("プロバイダーは Cloudflare の issuer で、aud は置いた種類の分だけ", () => {
    const only = render().resources.CloudflareOidcProvider?.Properties;
    expect(only.Url).toBe(`https://${ISSUER}`);
    expect(only.ClientIdList).toEqual([AUD.readonly]);
    expect(render(POWER).resources.CloudflareOidcProvider?.Properties.ClientIdList).toEqual([
      AUD.readonly,
      AUD.poweruser,
    ]);
  });

  it("Output はロールとプロバイダーの ARN。無いものは出さない", () => {
    expect(render().outputs).toEqual({
      RelayRoleArn: RELAY_ARN,
      ReadOnlyTeamRoleArn: ROLE_ARN.readonly,
      OidcProviderArn: PROVIDER_ARN,
    });
    expect(render(POWER).outputs.PowerUserTeamRoleArn).toBe(ROLE_ARN.poweruser);
    expect(render({ RelayStop: "chain" }).outputs.OidcProviderArn).toBeUndefined();
  });
});

describe("どの条件の組み合わせでも成り立つこと", () => {
  it("poweruser を無効にすると、aud・ロール名・チーム・管理ポリシーの痕跡が無い", () => {
    for (const c of COMBINATIONS.filter((x) => !x.power)) {
      // 無効のまま値だけ残っていても出てこない
      const leftover = {
        ...POWER,
        ...PASSABLE,
        EnablePowerUser: "false",
        PowerUserAllowedTeams: "team-power",
      };
      const text = JSON.stringify(render({ ...paramsOf(c), ...leftover }));
      for (const trace of [
        AUD.poweruser,
        "team-pu-role",
        "team-power",
        "ecs-task-a",
        "bedrock-job",
      ])
        expect(text.includes(trace), `${trace} ${JSON.stringify(c)}`).toBe(false);
      expect(text.toLowerCase()).not.toContain("poweruser");
    }
  });

  it("aud の条件は信頼では StringEquals、中継ロールの Deny では StringNotEquals だけ", () => {
    forEachCombination((r, c, label) => {
      const uses: string[] = [];
      for (const id of ["RelayRole", "ReadOnlyTeamRole", "PowerUserTeamRole"]) {
        if (!r.resources[id]) continue;
        const parts = { trust: trustOf(r, id), inline: statementsOf(r, id) };
        for (const [part, statements] of Object.entries(parts))
          for (const s of statements)
            for (const [op, keys] of Object.entries<Json>(s.Condition ?? {}))
              for (const [key, value] of Object.entries<Json>(keys))
                if (key.toLowerCase().endsWith(":aud")) {
                  expect(key, label).toBe(AUD_KEY);
                  for (const v of asList(value)) expect(v, label).toMatch(/^[^*?]+$/);
                  uses.push(`${id} ${part} ${s.Effect} ${op} ${asList(value).join()}`);
                }
      }
      const auds = kindsOf(c).map((k) => AUD[k]);
      expect(uses.sort(), label).toEqual(
        [
          `RelayRole trust Allow StringEquals ${auds.join()}`,
          ...kindsOf(c).flatMap((k) => [
            `RelayRole inline Deny StringNotEquals ${AUD[k]}`,
            `${ROLE_ID[k]} trust Allow StringEquals ${AUD[k]}`,
          ]),
        ].sort(),
      );
    });
  });

  it("中継ロールの信頼は aud と sub の StringEquals だけ（停止中も変わらない）", () => {
    forEachCombination((r, c, label) => {
      expect(trustOf(r, "RelayRole"), label).toEqual([
        {
          Sid: "RelayFromMcpWorker",
          Effect: "Allow",
          Principal: { Federated: PROVIDER_ARN },
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: {
              [AUD_KEY]: kindsOf(c).map((k) => AUD[k]),
              [SUB_KEY]: "worker:worker-id-0001",
            },
          },
        },
      ]);
    });
  });

  it("中継ロールの Allow・NotResource・種類ごとの Deny の対象が一致し、置いたロールと同じ", () => {
    forEachCombination((r, c, label) => {
      const [first] = Object.entries(inlinePolicies(r, "RelayRole")).filter(
        ([name]) => name !== STOP_POLICY && name !== REVOKE_POLICY,
      );
      const statements: Json[] = first?.[1].Statement;
      const allow = bySid(statements, "AssumeSameAccountTeamRoles");
      const outside = bySid(statements, "DenyAssumeOutsideApproved");
      const others = bySid(statements, "DenyOtherThanAssume");
      const kindDenies = statements.filter((s) => ![allow, outside, others].includes(s));
      const expected = kindsOf(c).map((k) => ROLE_ARN[k]);
      expect(asList(allow.Resource), label).toEqual(expected);
      expect(asList(outside.NotResource), label).toEqual(expected);
      expect(kindDenies, label).toEqual(
        kindsOf(c).map((k) => ({
          Sid: k === "readonly" ? "DenyReadonlyRoleForOtherAud" : "DenyPoweruserRoleForOtherAud",
          Effect: "Deny",
          Action: ASSUME_ACTIONS,
          Resource: ROLE_ARN[k],
          Condition: { StringNotEquals: { [AUD_KEY]: AUD[k] } },
        })),
      );
      expect(others, label).toEqual({
        Sid: "DenyOtherThanAssume",
        Effect: "Deny",
        NotAction: ASSUME_ACTIONS,
        Resource: "*",
      });
      expect(allow.Effect).toBe("Allow");
      expect(outside.Effect).toBe("Deny");
      for (const s of [allow, outside]) {
        expect(s.Action).toEqual(ASSUME_ACTIONS);
        expect(s.Condition).toBeUndefined();
      }
    });
  });

  it("チーム用ロールの信頼は 1 文で、中継ロールの ARN と全部の条件を持つ", () => {
    const teams = { readonly: ["team-a", "team-b"], poweruser: ["team-b", "team-c"] };
    forEachCombination((r, c, label) => {
      for (const k of kindsOf(c))
        expect(trustOf(r, ROLE_ID[k]), label).toEqual([
          {
            Sid: `AwsbridgeTeamViaRelay${k === "readonly" ? "Readonly" : "Poweruser"}`,
            Effect: "Allow",
            Principal: { AWS: RELAY_ARN },
            Action: ASSUME_ACTIONS,
            Condition: {
              StringEquals: { [AUD_KEY]: AUD[k], "aws:RequestTag/awsbridge_team": teams[k] },
              "ForAllValues:StringEquals": { "aws:TagKeys": ["awsbridge_team"] },
              StringLike: {
                "sts:SourceIdentity": ["*@example.com", "*@example.org"],
                "sts:RoleSessionName": "awsbridge-*",
              },
              Null: { "aws:RequestTag/awsbridge_team": "false", "sts:SourceIdentity": "false" },
            },
          },
        ]);
    });
  });

  it("7 つの Deny が両方のチーム用ロールに全部そろい、期待値と一致する", () => {
    forEachCombination((r, c, label) => {
      for (const k of kindsOf(c)) {
        const statements = inlinePolicies(r, ROLE_ID[k]).AwsbridgeDenies.Statement;
        expect(
          statements.map((s: Json) => s.Sid),
          label,
        ).toEqual(Object.keys(SEVEN_DENIES));
        for (const [sid, { Resource, ...expected }] of Object.entries(SEVEN_DENIES)) {
          const { Resource: actual, ...rest } = bySid(statements, sid);
          expect(rest, sid).toEqual({ Sid: sid, Effect: "Deny", ...expected });
          if (Resource) expect(actual, sid).toEqual(Resource);
        }
      }
    });
  });

  it("自己保護は、このスタックと、既存のスタックがあればその 2 ロール・プロバイダーを守る", () => {
    forEachCombination((r, c, label) => {
      const cfn = `arn:aws:cloudformation:*:${ACCOUNT}`;
      for (const k of kindsOf(c)) {
        const statements = statementsOf(r, ROLE_ID[k]);
        expect(sorted(bySid(statements, "DenyAwsbridgeIamWrite").Resource), label).toEqual(
          [
            `${IAM}:role/awsbridge/*`,
            `${IAM}:policy/awsbridge/*`,
            PROVIDER_ARN,
            ...(c.email
              ? [
                  `${IAM}:role/EmailViewer`,
                  `${IAM}:role/EmailDebugger`,
                  `${IAM}:oidc-provider/oidc.example.com`,
                ]
              : []),
          ].sort(),
        );
        expect(sorted(bySid(statements, "DenyAwsbridgeStackWrite").Resource), label).toEqual(
          [
            `${cfn}:stack/${STACK}/*`,
            ...(c.email ? [`${cfn}:stack/awsbridge-email/*`] : []),
            ...(c.stackSet
              ? [`${cfn}:stack/StackSet-awsbridge-set-*/*`, `${cfn}:stackset/awsbridge-set:*`]
              : []),
          ].sort(),
        );
      }
    });
  });

  it("Allow は、中継ロールの引き受け・readonly の GetScopedCredentials・列挙した PassRole だけ", () => {
    forEachCombination((r, c, label) => {
      const allows = (id: string) => statementsOf(r, id).filter((s) => s.Effect === "Allow");
      expect(allows("RelayRole"), label).toHaveLength(1);
      expect(allows("ReadOnlyTeamRole"), label).toEqual([
        {
          Sid: "AllowGetScopedCredentials",
          Effect: "Allow",
          Action: "sts:GetScopedCredentials",
          Resource: "*",
        },
      ]);
      if (!c.power) return;
      const pass = (sid: string, arns: string, service: string) => ({
        Sid: sid,
        Effect: "Allow",
        Action: "iam:PassRole",
        Resource: arns.split(","),
        Condition: {
          StringEquals: { "aws:CalledViaAWSMCP": MCP, "iam:PassedToService": service },
        },
      });
      expect(allows("PowerUserTeamRole"), label).toEqual(
        c.pass
          ? [
              pass(
                "PassRoleForEcsRunTask",
                PASSABLE.PowerUserPassableEcsTaskRoleArns,
                "ecs-tasks.amazonaws.com",
              ),
              pass(
                "PassRoleForBedrockJobs",
                PASSABLE.PowerUserPassableBedrockServiceRoleArns,
                "bedrock.amazonaws.com",
              ),
            ]
          : [],
      );
    });
  });

  it("底の Deny は poweruser にだけ常に載り、ほかの条件では変わらない", () => {
    forEachCombination((r, c, label) => {
      for (const id of ["RelayRole", "ReadOnlyTeamRole"])
        expect(inlinePolicies(r, id)[FLOOR_POLICY], label).toBeUndefined();
      if (!c.power) return;
      expect(inlinePolicies(r, "PowerUserTeamRole")[FLOOR_POLICY], label).toEqual({
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "DenyDetectionTamper",
            Effect: "Deny",
            Action: [
              "guardduty:DeleteDetector",
              "guardduty:UpdateDetector",
              "config:StopConfigurationRecorder",
              "config:DeleteConfigurationRecorder",
              "config:DeleteDeliveryChannel",
              "securityhub:DisableSecurityHub",
              "access-analyzer:DeleteAnalyzer",
            ],
            Resource: "*",
          },
          {
            Sid: "DenyExternalSharing",
            Effect: "Deny",
            Action: [
              "kms:CreateGrant",
              "ec2:ModifySnapshotAttribute",
              "ec2:ModifyImageAttribute",
              "rds:ModifyDBSnapshotAttribute",
              "rds:ModifyDBClusterSnapshotAttribute",
              "ram:CreateResourceShare",
              "ram:AssociateResourceShare",
            ],
            Resource: "*",
          },
        ],
      });
    });
  });

  it("空の要素・壊れた ARN・広すぎる ARN・値の抜けが残らない", () => {
    forEachCombination((r, _c, label) => {
      const text = JSON.stringify(r.resources);
      for (const ng of ['""', "[]", "{}", "null", "undefined", "${", "[object"])
        expect(text.includes(ng), `${ng} ${label}`).toBe(false);
      for (const id of ["RelayRole", "ReadOnlyTeamRole", "PowerUserTeamRole"])
        for (const s of statementsOf(r, id))
          for (const arn of asList(s.Resource ?? s.NotResource)) {
            if (arn === "*") continue;
            if (s.Sid === "DenyPassRoleOutsideAccount") {
              expect(arn, label).toBe(`${IAM}:role/*`);
              continue;
            }
            expect(arn, label).toMatch(
              /^arn:aws:(iam::111122223333:(role|policy|oidc-provider)\/[\w.-]+(\/[\w.*-]+)*|cloudformation:\*:111122223333:(stack|stackset)\/[\w-]+[\w*:/-]+|ssm:\*:111122223333:parameter\/\*)$/,
            );
          }
    });
  });

  it("停止と失効は専用の名前のポリシーで、決めたロールにだけ載る", () => {
    forEachCombination((r, c, label) => {
      const roles = ["RelayRole", ...kindsOf(c).map((k) => ROLE_ID[k])];
      const stopped = [
        ...(c.stop === "chain" ? ["RelayRole"] : []),
        ...stoppedKinds(c).map((k) => ROLE_ID[k]),
      ];
      for (const id of roles) {
        const policies = inlinePolicies(r, id);
        expect(policies[STOP_POLICY], `${id} ${label}`).toEqual(
          stopped.includes(id)
            ? {
                Version: "2012-10-17",
                Statement: [
                  { Sid: "DenyAllWhenRelayStop", Effect: "Deny", Action: "*", Resource: "*" },
                ],
              }
            : undefined,
        );
        expect(policies[REVOKE_POLICY], `${id} ${label}`).toEqual(
          c.revoke
            ? {
                Version: "2012-10-17",
                Statement: [
                  {
                    Sid: "DenyTokensIssuedBefore",
                    Effect: "Deny",
                    Action: "*",
                    Resource: "*",
                    Condition: { DateLessThan: { "aws:TokenIssueTime": CUTOFF } },
                  },
                  {
                    Sid: "DenyTokensWithoutIssueTime",
                    Effect: "Deny",
                    Action: "*",
                    Resource: "*",
                    Condition: { Null: { "aws:TokenIssueTime": "true" } },
                  },
                ],
              }
            : undefined,
        );
      }
      // email 方式のロールなど、このスタックに無いロールには何も載せない
      const owned = roles.map((id) => r.resources[id]?.Properties.RoleName);
      for (const x of Object.values(r.resources))
        if (x.Type === "AWS::IAM::RolePolicy")
          expect(owned, label).toContain(x.Properties.RoleName);
    });
  });

  it("プロバイダーは置いた種類の aud を持ち、変わるのは chain（消える）と EnablePowerUser だけ", () => {
    forEachCombination((r, c, label) => {
      const expected = render(c.power ? POWER : {}).resources.CloudflareOidcProvider;
      expect(expected?.Properties.ClientIdList).toEqual(kindsOf(c).map((k) => AUD[k]));
      expect(r.resources.CloudflareOidcProvider, label).toEqual(
        c.stop === "chain" ? undefined : expected,
      );
    });
  });

  it("種類を選ぶ停止で増えるのは停止のポリシーだけで、ほかのリソースは 1 つも変わらない", () => {
    const cases = COMBINATIONS.filter((c) => c.stop === "readonly" || c.stop === "poweruser");
    expect(cases).toHaveLength(64);
    for (const c of cases) {
      const label = JSON.stringify(c);
      const before = render(paramsOf({ ...c, stop: "none" }));
      const after = render(paramsOf(c));
      const added = Object.keys(after.resources).filter((id) => !(id in before.resources));
      const policy = c.stop === "readonly" ? "ReadOnlyTeamStopPolicy" : "PowerUserTeamStopPolicy";
      // poweruser の無いアカウントで poweruser を止めても、何も起きない
      expect(added, label).toEqual(c.stop === "poweruser" && !c.power ? [] : [policy]);
      const rest = Object.entries(after.resources).filter(([id]) => !added.includes(id));
      expect(Object.fromEntries(rest), label).toEqual(before.resources);
      expect(after.outputs, label).toEqual(before.outputs);
    }
  });
});

describe("引き受けの評価", () => {
  it("1 段目は、置いた種類の aud と、その Worker の sub だけを通す", () => {
    const both = render(POWER);
    expect(canEnterRelay(both, { aud: AUD.readonly })).toBe(true);
    expect(canEnterRelay(both, { aud: AUD.poweruser })).toBe(true);
    expect(canEnterRelay(both, { aud: "aud-for-other" })).toBe(false);
    expect(canEnterRelay(render(), { aud: AUD.poweruser })).toBe(false);
    for (const sub of [
      "worker:worker-id-0002",
      "worker:worker-id-0001:preview:1",
      "worker:worker-id-00011",
    ])
      expect(canEnterRelay(both, { aud: AUD.readonly, sub }), sub).toBe(false);
  });

  it("2 段目は、自分の種類の aud の中継のセッションだけを通す", () => {
    const r = render(POWER);
    for (const k of KINDS) {
      expect(canAssumeTeamRole(r, AUD[k], k)).toBe(true);
      expect(canAssumeTeamRole(r, AUD[k === "readonly" ? "poweruser" : "readonly"], k)).toBe(false);
      expect(canAssumeTeamRole(r, undefined, k), "aud のキーが無い").toBe(false);
    }
  });

  it("種類の境目は、信頼と中継ロールの Deny のどちらか片方だけでも拒否する", () => {
    const r = render(POWER);
    const context = { [AUD_KEY]: AUD.readonly };
    const req = { action: "sts:AssumeRole", resource: ROLE_ARN.poweruser, context };
    expect(isDenied(statementsOf(r, "RelayRole"), req)).toBe(true);
    const full = {
      ...context,
      "aws:RequestTag/awsbridge_team": "team-b",
      "aws:TagKeys": ["awsbridge_team"],
      "sts:SourceIdentity": "user@example.com",
      "sts:RoleSessionName": "awsbridge-team-b-0001",
    };
    const trust = trustOf(r, "PowerUserTeamRole");
    expect(isAllowed(trust, { ...req, context: full })).toBe(false);
    expect(isAllowed(trust, { ...req, context: { ...full, [AUD_KEY]: AUD.poweruser } })).toBe(true);
  });

  it("2 段目は、チーム・タグ・SourceIdentity・セッション名のどれが崩れても拒否する", () => {
    const r = render(POWER);
    const team = "aws:RequestTag/awsbridge_team";
    const broken: Record<string, string | string[] | undefined>[] = [
      { [team]: "team-c" },
      { [team]: undefined, "aws:TagKeys": undefined },
      { "aws:TagKeys": ["awsbridge_team", "extra"] },
      { "sts:SourceIdentity": undefined },
      { "sts:SourceIdentity": "user@example.net" },
      { "sts:RoleSessionName": "other-session" },
    ];
    for (const change of broken)
      expect(canAssumeTeamRole(r, AUD.readonly, "readonly", change), JSON.stringify(change)).toBe(
        false,
      );
  });

  it("中継ロールは、チーム用ロールのほかのロールを引き受けられない", () => {
    const statements = statementsOf(render(POWER), "RelayRole");
    for (const resource of [`${IAM}:role/admin`, `${IAM}:role/awsbridge/other`])
      for (const aud of Object.values(AUD))
        expect(
          isDenied(statements, {
            action: "sts:AssumeRole",
            resource,
            context: { [AUD_KEY]: aud },
          }),
          resource,
        ).toBe(true);
  });

  // 同じアカウントのリソースポリシーがロールを直接許可すると、ロール側の Allow は要らない。
  // 止められるのは明示の Deny だけなので、Allow の有無は見ずに Deny だけで判定する
  const allowedByResourcePolicy = (statements: Json[], req: IamRequest) =>
    isAllowed([...statements, { Effect: "Allow", Action: "*", Resource: "*" }], req);
  const BUCKET_OBJECT = "arn:aws:s3:::bucket/key";

  it("中継ロールは、リソースポリシーが許可しても、引き受けのほかは何もできない", () => {
    const statements = statementsOf(render(POWER), "RelayRole");
    for (const context of [{ [AUD_KEY]: AUD.readonly }, { "aws:CalledViaAWSMCP": MCP }])
      for (const action of [
        "s3:GetObject",
        "kms:Decrypt",
        "secretsmanager:GetSecretValue",
        "sts:GetScopedCredentials",
        "sts:AssumeRoleWithWebIdentity",
      ])
        expect(
          allowedByResourcePolicy(statements, { action, resource: BUCKET_OBJECT, context }),
          action,
        ).toBe(false);
    for (const action of ASSUME_ACTIONS)
      expect(
        allowedByResourcePolicy(statements, {
          action,
          resource: ROLE_ARN.readonly,
          context: { [AUD_KEY]: AUD.readonly },
        }),
        action,
      ).toBe(true);
  });

  it("チーム用ロールは、リソースポリシーが許可しても、MCP の外では使えない", () => {
    const r = render(POWER);
    for (const k of KINDS) {
      const use = (context: Record<string, string>) =>
        allowedByResourcePolicy(statementsOf(r, ROLE_ID[k]), {
          action: "s3:GetObject",
          resource: BUCKET_OBJECT,
          context,
        });
      expect(use({}), k).toBe(false);
      expect(use({ "aws:CalledViaAWSMCP": "other-mcp.amazonaws.com" }), k).toBe(false);
      expect(use({ "aws:CalledViaAWSMCP": MCP }), k).toBe(true);
    }
  });

  it("片方の種類だけを止めると、その種類は何もできず、もう一方は 1 段目・2 段目・利用のどれも変わらない", () => {
    for (const stop of KINDS) {
      const other = stop === "readonly" ? "poweruser" : "readonly";
      const before = render(POWER);
      const r = render({ ...POWER, RelayStop: stop });
      // 止めた種類も引き受けまでは通る。その先は、チーム用ロールの Deny が全部止める
      expect(canEnterRelay(r, { aud: AUD[stop] })).toBe(true);
      expect(canEnterRelay(r, { aud: AUD[other] })).toBe(true);
      expect(canAssumeTeamRole(r, AUD[other], other)).toBe(true);
      expect(inlinePolicies(r, ROLE_ID[other])).toEqual(inlinePolicies(before, ROLE_ID[other]));
      expect(inlinePolicies(r, "RelayRole")).toEqual(inlinePolicies(before, "RelayRole"));
      const use = {
        action: "s3:GetObject",
        resource: "*",
        context: { "aws:CalledViaAWSMCP": MCP },
      };
      const gsc = { action: "sts:GetScopedCredentials", resource: "*", context: {} };
      for (const req of [use, gsc]) {
        expect(isDenied(statementsOf(r, ROLE_ID[stop]), req), req.action).toBe(true);
        expect(isDenied(statementsOf(r, ROLE_ID[other]), req), req.action).toBe(false);
      }
    }
  });

  it("chain は、1 段目・2 段目・利用・GetScopedCredentials を全部止める", () => {
    const r = render({ ...POWER, RelayStop: "chain" });
    for (const k of KINDS) {
      expect(canEnterRelay(r, { aud: AUD[k] })).toBe(false);
      expect(canAssumeTeamRole(r, AUD[k], k)).toBe(false);
      for (const action of ["s3:GetObject", "sts:GetScopedCredentials"])
        expect(
          isDenied(statementsOf(r, ROLE_ID[k]), {
            action,
            resource: "*",
            context: { "aws:CalledViaAWSMCP": MCP },
          }),
        ).toBe(true);
    }
  });

  it("chain の停止の Deny は、プロバイダーの削除を待たずに入る", () => {
    const { dependencies } = render({ ...POWER, RelayStop: "chain" });
    const closure = (id: string): string[] => [
      id,
      ...(dependencies[id] ?? []).flatMap((d) => closure(d)),
    ];
    const provider = "CloudflareOidcProvider";
    for (const id of ["RelayStopPolicy", "ReadOnlyTeamStopPolicy", "PowerUserTeamStopPolicy"]) {
      expect(dependencies[id], id).toHaveLength(1);
      expect(closure(id), id).toContain("RelayRole");
      expect(closure(id), id).not.toContain(provider);
    }
    // 見方が空振りしていないこと: ふつうは中継ロールがプロバイダーの後に作られる
    expect(render(POWER).dependencies.RelayRole).toEqual([provider]);
  });

  it("既存のスタックの 4 つの値は、それぞれ両方のロールの自己保護に入る", () => {
    const cases = {
      EmailStackName: ["changed", `arn:aws:cloudformation:*:${ACCOUNT}:stack/changed/*`],
      EmailReadOnlyRoleName: ["changed", `${IAM}:role/changed`],
      EmailDebugRoleName: ["changed", `${IAM}:role/changed`],
      EmailIssuerHost: ["changed.example.com", `${IAM}:oidc-provider/changed.example.com`],
    };
    for (const [name, [value, arn]] of Object.entries(cases) as [string, [string, string]][])
      for (const k of KINDS) {
        const protectedBy = (extra: Record<string, string>) =>
          statementsOf(render({ ...POWER, ...EMAIL, ...extra }), ROLE_ID[k])
            .filter((s) => /^DenyAwsbridge(Iam|Stack)Write$/.test(s.Sid))
            .flatMap((s) => asList(s.Resource));
        expect(protectedBy({}), name).not.toContain(arn);
        expect(protectedBy({ [name]: value }), name).toContain(arn);
      }
  });

  it("失効は、締め切りより前に発行したセッションだけを止める", () => {
    const r = render({ ...POWER, RevokeIssuedBefore: CUTOFF });
    for (const id of ["RelayRole", "ReadOnlyTeamRole", "PowerUserTeamRole"]) {
      const action = id === "RelayRole" ? "sts:AssumeRole" : "sts:GetScopedCredentials";
      const resource = id === "RelayRole" ? ROLE_ARN.readonly : "*";
      const at = (time?: string) =>
        isDenied(statementsOf(r, id), {
          action,
          resource,
          context: { [AUD_KEY]: AUD.readonly, ...(time ? { "aws:TokenIssueTime": time } : {}) },
        });
      expect(at(), `${id} 発行時刻のキーが無い`).toBe(true);
      expect(at("2026-01-02T03:04:04Z"), id).toBe(true);
      expect(at(CUTOFF), id).toBe(false);
    }
  });

  it("MCP の外の直接の呼び出しは拒否し、GetScopedCredentials だけは親から通す", () => {
    const r = render(POWER);
    for (const k of KINDS) {
      const statements = statementsOf(r, ROLE_ID[k]);
      const denied = (action: string, context = {}, resource = "*") =>
        isDenied(statements, { action, resource, context });
      expect(denied("s3:GetObject")).toBe(true);
      expect(denied("s3:GetObject", { "aws:CalledViaAWSMCP": "other-mcp.amazonaws.com" })).toBe(
        true,
      );
      expect(denied("s3:GetObject", { "aws:CalledViaAWSMCP": MCP })).toBe(false);
      expect(denied("sts:GetScopedCredentials")).toBe(false);
      expect(denied("sts:AssumeRole", { "aws:CalledViaAWSMCP": MCP })).toBe(true);
    }
  });

  it("自己保護は書き込みと PassRole を拒否し、読み取りとほかのロールは妨げない", () => {
    const statements = statementsOf(render({ ...POWER, ...EMAIL }), "PowerUserTeamRole");
    const denied = (action: string, resource: string) =>
      isDenied(statements, { action, resource, context: { "aws:CalledViaAWSMCP": MCP } });
    const protectedRoles = [
      RELAY_ARN,
      ROLE_ARN.readonly,
      ROLE_ARN.poweruser,
      `${IAM}:role/EmailViewer`,
      `${IAM}:role/EmailDebugger`,
    ];
    for (const arn of protectedRoles) {
      for (const action of ["iam:PassRole", "iam:DeleteRolePolicy", "iam:DeleteRole"])
        expect(denied(action, arn), `${action} ${arn}`).toBe(true);
      expect(denied("iam:GetRole", arn), arn).toBe(false);
    }
    for (const arn of [PROVIDER_ARN, `${IAM}:oidc-provider/oidc.example.com`])
      expect(denied("iam:DeleteOpenIDConnectProvider", arn), arn).toBe(true);
    const stack = (name: string) =>
      `arn:aws:cloudformation:ap-northeast-1:${ACCOUNT}:stack/${name}/0001`;
    for (const name of [STACK, "awsbridge-email"]) {
      expect(denied("cloudformation:UpdateStack", stack(name)), name).toBe(true);
      expect(denied("cloudformation:DescribeStacks", stack(name)), name).toBe(false);
    }
    expect(denied("cloudformation:UpdateStack", stack("app"))).toBe(false);
    expect(denied("iam:PassRole", `${IAM}:role/ecs-task`)).toBe(false);
  });
});

describe("poweruser の PassRole", () => {
  const canPass = (
    extra: Record<string, string>,
    resource: string,
    service = "ecs-tasks.amazonaws.com",
    context: Record<string, string> = { "aws:CalledViaAWSMCP": MCP },
  ) =>
    isAllowed(statementsOf(render({ ...POWER, ...extra }), "PowerUserTeamRole"), {
      action: "iam:PassRole",
      resource,
      context: { "iam:PassedToService": service, ...context },
    });
  const ECS = "PowerUserPassableEcsTaskRoleArns";
  const BEDROCK = "PowerUserPassableBedrockServiceRoleArns";

  it("列挙したロールを、決めたサービスに、MCP 経由でだけ渡せる", () => {
    const task = `${IAM}:role/ecs-task-a`;
    const job = `${IAM}:role/bedrock-job`;
    expect(canPass(PASSABLE, task)).toBe(true);
    expect(canPass(PASSABLE, job, "bedrock.amazonaws.com")).toBe(true);
    expect(canPass({}, task)).toBe(false);
    expect(canPass(PASSABLE, task, "bedrock.amazonaws.com")).toBe(false);
    expect(canPass(PASSABLE, job)).toBe(false);
    expect(canPass(PASSABLE, task, "lambda.amazonaws.com")).toBe(false);
    expect(canPass(PASSABLE, `${IAM}:role/other`)).toBe(false);
    expect(canPass(PASSABLE, task, "ecs-tasks.amazonaws.com", {})).toBe(false);
  });

  it("片方だけ空なら、もう片方の文だけを置く。両方空ならポリシーを置かない", () => {
    const sids = (extra: Record<string, string>) =>
      inlinePolicies(render({ ...POWER, ...extra }), "PowerUserTeamRole")[
        PASS_POLICY
      ]?.Statement.map((s: Json) => s.Sid);
    expect(sids({ [ECS]: PASSABLE[ECS] })).toEqual([
      "PassRoleForEcsRunTask",
      "DenyPassRoleOutsideAccount",
    ]);
    expect(sids({ [BEDROCK]: PASSABLE[BEDROCK] })).toEqual([
      "PassRoleForBedrockJobs",
      "DenyPassRoleOutsideAccount",
    ]);
    expect(sids({})).toBeUndefined();
  });

  it("awsbridge のロールと email 方式の 2 ロールは、Allow に書かれても渡せない", () => {
    for (const arn of [
      RELAY_ARN,
      ROLE_ARN.readonly,
      ROLE_ARN.poweruser,
      `${IAM}:role/awsbridge/other`,
      `${IAM}:role/EmailViewer`,
      `${IAM}:role/EmailDebugger`,
    ]) {
      expect(canPass({ ...EMAIL, [ECS]: arn }, arn), arn).toBe(false);
      expect(canPass({ ...EMAIL, [BEDROCK]: arn }, arn, "bedrock.amazonaws.com"), arn).toBe(false);
    }
  });

  it("別のアカウントのロールは、Allow に書かれても渡せない", () => {
    const arn = "arn:aws:iam::444455556666:role/ecs-task-a";
    expect(canPass({ [ECS]: arn }, arn)).toBe(false);
  });

  it("ARN は完全な形だけを受ける", () => {
    for (const name of [ECS, BEDROCK])
      for (const bad of [
        `${IAM}:role/*`,
        `${IAM}:role/ecs-?`,
        `${IAM}:role/`,
        `${IAM}:role/app/`,
        `${IAM}:user/a`,
        "arn:aws:iam::*:role/a",
        "arn:aws:iam::1111:role/a",
        "ecs-task-a",
        `${IAM}:role/a, ${IAM}:role/b`,
        `${IAM}:role/a,`,
      ])
        expect(() => render({ ...POWER, [name]: bad }), `${name} ${bad}`).toThrow(
          TemplateInputError,
        );
  });

  it("停止と失効は、PassRole と底の Deny を足しても効く", () => {
    const task = `${IAM}:role/ecs-task-a`;
    const at = { "aws:CalledViaAWSMCP": MCP, "aws:TokenIssueTime": "2026-01-01T00:00:00Z" };
    const ecs = "ecs-tasks.amazonaws.com";
    expect(canPass(PASSABLE, task, ecs, at)).toBe(true);
    for (const stop of ["poweruser", "chain"])
      expect(canPass({ ...PASSABLE, RelayStop: stop }, task, ecs, at), stop).toBe(false);
    expect(canPass({ ...PASSABLE, RevokeIssuedBefore: CUTOFF }, task, ecs, at)).toBe(false);
    expect(canPass({ ...PASSABLE, RelayStop: "readonly" }, task, ecs, at)).toBe(true);
  });
});

describe("評価器", () => {
  it("実在しない日時は、別の日に補正せずに失敗する", () => {
    const statement = {
      Effect: "Deny",
      Action: "*",
      Resource: "*",
      Condition: { DateLessThan: { "aws:TokenIssueTime": "2026-02-31T00:00:00Z" } },
    };
    const context = { "aws:TokenIssueTime": "2026-01-01T00:00:00Z" };
    expect(() =>
      matchingStatements([statement], { action: "a:b", resource: "*", context }),
    ).toThrow("実在しない日時");
  });
});

describe("文字数の上限", () => {
  // 名前・パス・aud はパラメーターで許す最長、チームは 16 文字を 50 個
  const long = (prefix: string, n: number) => prefix.padEnd(n, "x");
  const teams = Array.from({ length: 50 }, (_, i) => long(`team-${i}-`, 16)).join();
  // PassRole は 5 + 5 個で、ロール名は上限の 64 文字
  const passable = (kind: string) =>
    Array.from({ length: 5 }, (_, i) => `${IAM}:role/${long(`${kind}-${i}-`, 64)}`).join();
  const LONG = {
    ...EMAIL,
    ...POWER,
    McpWorkerId: long("w", 64),
    ReadOnlyAudience: long("https://r.example.com/", 64),
    PowerUserAudience: long("https://p.example.com/", 64),
    RolePath: long("awsbridge-", 32),
    RelayRoleName: long("relay-", 64),
    ReadOnlyTeamRoleName: long("ro-", 64),
    PowerUserTeamRoleName: long("pu-", 64),
    AllowedSourceIdentities: "*@example.com,*@example.org,*@dept.example.net",
    ReadOnlyAllowedTeams: teams,
    PowerUserAllowedTeams: teams,
    EmailStackName: long("e", 128),
    EmailReadOnlyRoleName: long("er", 64),
    EmailDebugRoleName: long("ed", 64),
    EmailIssuerHost: `${long("h", 60)}.${long("h", 60)}.${long("h", 60)}.example.com`,
    StackSetName: long("s", 128),
    PowerUserPassableEcsTaskRoleArns: passable("ecs"),
    PowerUserPassableBedrockServiceRoleArns: passable("bedrock"),
    RelayStop: "chain",
    RevokeIssuedBefore: CUTOFF,
  };

  it("長い値でも、信頼（上限 2,048）とインラインの合計（上限 10,240）は 90% に収まる", () => {
    const r = renderTemplate(
      tpl,
      { ...BASE, ...LONG },
      { account: ACCOUNT, stackName: long("t", 128) },
    );
    for (const id of ["RelayRole", "ReadOnlyTeamRole", "PowerUserTeamRole"]) {
      expect(size(r.resources[id]?.Properties.AssumeRolePolicyDocument), id).toBeLessThanOrEqual(
        2048 * 0.9,
      );
      const total = Object.values(inlinePolicies(r, id)).reduce((n, d) => n + size(d), 0);
      expect(total, id).toBeLessThanOrEqual(10240 * 0.9);
    }
  });

  // 通常時に配置できる入力なら、停止と失効も必ず載る（後から足して上限を超えると、緊急停止が失敗する）
  it("すべての値が上限いっぱいでも、停止と失効まで載せて 10,240 に収まる", () => {
    const account = "111122223333";
    const partition = "aws-us-gov"; // 一番長いパーティション
    const limit = Number(tpl.Parameters.PowerUserPassableEcsTaskRoleArns.MaxLength);
    /** 5 件で MaxLength ちょうどになる一覧（パスで長さを合わせる）。 */
    const fullList = (kind: string) => {
      const each = Math.floor((limit - 4) / 5);
      return Array.from({ length: 5 }, (_, i) => {
        const n = i < 4 ? each : limit - 4 - each * 4;
        const head = `arn:${partition}:iam::${account}:role/`;
        return `${head}${"p".repeat(n - head.length - 65)}/${long(`${kind}-${i}-`, 64)}`;
      }).join();
    };
    const MAX = {
      ...LONG,
      EmailIssuerHost: "h".repeat(253),
      PowerUserPassableEcsTaskRoleArns: fullList("ecs"),
      PowerUserPassableBedrockServiceRoleArns: fullList("bedrock"),
    };
    const run = (extra: Record<string, string> = {}) =>
      renderTemplate(
        tpl,
        { ...BASE, ...MAX, ...extra },
        { account, stackName: long("t", 128), partition },
      );
    // 本当に上限であること: インラインに入る値は、どれも 1 文字も伸ばせず、6 件目も足せない
    for (const [name, value] of Object.entries(MAX)) {
      if (/Teams$|Identities$|^RelayStop$|^EnablePowerUser$|^EmailStackExists$/.test(name))
        continue;
      expect(() => run({ [name]: `${value}x` }), name).toThrow(TemplateInputError);
    }
    const six = Array.from({ length: 6 }, (_, i) => `${IAM}:role/r${i}`).join();
    for (const name of [
      "PowerUserPassableEcsTaskRoleArns",
      "PowerUserPassableBedrockServiceRoleArns",
    ])
      expect(() => run({ [name]: six }), name).toThrow(TemplateInputError);

    const r = run();
    const total = (id: string) =>
      Object.values(inlinePolicies(r, id)).reduce((n, d) => n + size(d), 0);
    expect(Object.keys(inlinePolicies(r, "PowerUserTeamRole")).sort()).toEqual([
      "AwsbridgeDenies",
      FLOOR_POLICY,
      PASS_POLICY,
      STOP_POLICY,
      REVOKE_POLICY,
    ]);
    // 後で FAS の除外の 2 文に替えると増える分
    const FAS_EXCEPTION = 404;
    for (const id of ["RelayRole", "ReadOnlyTeamRole", "PowerUserTeamRole"])
      expect(total(id) + FAS_EXCEPTION, id).toBeLessThanOrEqual(10240);
  });

  it("テンプレートは、S3 を使わずに渡せる 51,200 バイトに収まる", async () => {
    const { statSync } = await import("node:fs");
    expect(statSync(TEAM_TEMPLATE_PATH).size).toBeLessThanOrEqual(51200);
  });
});

describe("入力の検査", () => {
  const rejects = (extra: Record<string, string>) =>
    expect(() => render(extra), JSON.stringify(extra)).toThrow(TemplateInputError);

  it("既定は止めない・poweruser なし。決めないと進めない値には既定が無い", () => {
    const p = tpl.Parameters;
    expect(p.EnablePowerUser.Default).toBe("false");
    expect(p.RelayStop.Default).toBe("none");
    expect(p.RevokeIssuedBefore.Default).toBe("");
    for (const name of [
      "CloudflareAccountId",
      "McpWorkerId",
      "ReadOnlyAudience",
      "AllowedSourceIdentities",
      "ReadOnlyAllowedTeams",
      "EmailStackExists",
    ])
      expect(p[name].Default, name).toBeUndefined();
  });

  it("ワイルドカード・引用符・空白・区切りの崩れを、どの値にも入れられない", () => {
    const names = Object.keys(tpl.Parameters);
    expect(names.length).toBeGreaterThan(15);
    for (const name of names) {
      const def = tpl.Parameters[name];
      expect(def.Type, name).toBe("String");
      expect(Boolean(def.AllowedPattern || def.AllowedValues), name).toBe(true);
      // 既存のロール名は "," を含みうる（awsbridge.yaml が許す）。一覧には入らないので害は無い
      const commas = /^Email.*RoleName$/.test(name) ? [] : [",", "a,,b"];
      for (const bad of ["*", "?", "a*", "a?", 'a"b', "a\\b", "a b", "$" + "{x}", "a\n", ...commas])
        rejects({ ...POWER, ...EMAIL, [name]: bad });
    }
  });

  it("形の決まった値", () => {
    rejects({ CloudflareAccountId: "0123" });
    rejects({ McpWorkerId: "worker-id-0001:preview:1" });
    rejects({ McpWorkerId: "" });
    rejects({ ReadOnlyAudience: "" });
    for (const path of ["", "/", "/awsbridge", "awsbridge/", "a//b", "x".repeat(33)])
      rejects({ RolePath: path });
    expect(render({ RolePath: "corp/awsbridge" }).resources.RelayRole?.Properties.Path).toBe(
      "/corp/awsbridge/",
    );
    for (const teams of ["", "Team-A", "team_a", "x".repeat(17), "team-a, team-b", "team-a,"])
      rejects({ ReadOnlyAllowedTeams: teams });
    for (const id of ["*", "*@*", "*@*.com", "*@example", "user", "", "*@example.com,*"])
      rejects({ AllowedSourceIdentities: id });
    for (const t of ["2026-01-02", "2026-13-02T03:04:05Z", "2026-01-02T03:04:05+09:00"])
      rejects({ RevokeIssuedBefore: t });
    for (const day of ["02-30", "02-31", "04-31", "06-31", "09-31", "11-31", "01-32", "00-10"])
      rejects({ RevokeIssuedBefore: `2028-${day}T00:00:00Z` });
    for (const year of ["2026", "2027", "2100", "1900"])
      rejects({ RevokeIssuedBefore: `${year}-02-29T00:00:00Z` });
    for (const date of ["2028-02-29", "2000-02-29", "2026-02-28", "2026-04-30", "2026-12-31"])
      expect(() => render({ RevokeIssuedBefore: `${date}T23:59:59Z` }), date).not.toThrow();
    rejects({ RelayStop: "all" });
    rejects({ EnablePowerUser: "yes" });
  });

  it("poweruser を有効にするなら、aud とチームが要り、aud は readonly と違う値にする", () => {
    rejects({ ...POWER, PowerUserAudience: "" });
    rejects({ ...POWER, PowerUserAllowedTeams: "" });
    rejects({ ...POWER, PowerUserAudience: AUD.readonly });
  });

  it("既存のスタックの値は、全部そろえるか、全部空にする", () => {
    const { EmailStackExists: _, ...values } = EMAIL;
    for (const name of Object.keys(values)) {
      rejects({ ...EMAIL, [name]: "" });
      rejects({ [name]: EMAIL[name as keyof typeof EMAIL] });
    }
  });
});
