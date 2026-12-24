// チーム方式の 1 アカウント分の IAM の期待値を、テンプレートのパラメーターと同じ値から作る。
// テンプレートを読まずに組み立てるので、静的な検査はテンプレートの展開と、実状態の検査は実際の IAM と突き合わせられる。
// 純粋関数だけ。ARN やアカウント ID を含むので、結果をそのまま出力しないこと。
import type { RoleKind } from "../../../src/teams/types";
import type { TemplateContext } from "./template";

export type RelayStop = "none" | "readonly" | "poweruser" | "chain";

export interface PolicyStatement {
  Sid: string;
  Effect: "Allow" | "Deny";
  Principal?: Record<string, string>;
  Action?: string | string[];
  NotAction?: string[];
  Resource?: string | string[];
  NotResource?: string | string[];
  Condition?: Record<string, Record<string, string | string[]>>;
}
export interface PolicyDocument {
  Version: "2012-10-17";
  Statement: PolicyStatement[];
}

export interface IamSettings extends TemplateContext {
  cloudflareAccountId: string;
  workerId: string;
  rolePath: string;
  roleNames: { relay: string; readonly: string; poweruser: string };
  audiences: { readonly: string; poweruser: string };
  sourceIdentityPatterns: string[];
  readonlyTeams: string[];
  /** poweruser を置くアカウントだけ。 */
  poweruser?: {
    teams: string[];
    passableEcsTaskRoleArns: string[];
    passableBedrockServiceRoleArns: string[];
  };
  emailStack?: {
    stackName: string;
    readOnlyRoleName: string;
    debugRoleName: string;
    issuerHost: string;
  };
  stackSetName?: string;
  relayStop: RelayStop;
  revokeIssuedBefore?: string;
  /** 底の Deny を置くか。省略は置く。 */
  floorDenies?: boolean;
}

export interface ExpectedRole {
  name: string;
  path: string;
  maxSessionDuration: number;
  trust: PolicyDocument;
  managedPolicyArns: string[];
  inline: Record<string, PolicyDocument>;
}
export interface ExpectedIam {
  /** 全種類の停止中は置かない。 */
  provider?: { url: string; clientIds: string[] };
  roles: { relay: ExpectedRole; readonly: ExpectedRole; poweruser?: ExpectedRole };
}

export const POLICY_NAMES = {
  relay: "AwsbridgeRelay",
  denies: "AwsbridgeDenies",
  getScopedCredentials: "AwsbridgeGetScopedCredentials",
  passRole: "AwsbridgePassRole",
  floorDenies: "AwsbridgeFloorDenies",
  stop: "AwsbridgeRelayStop",
  revoke: "AwsbridgeRevokeIssuedBefore",
} as const;

export const MAX_SESSION_SECONDS = 3600;
const ASSUME_ACTIONS = ["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"];
const MCP_SERVER = "aws-mcp.amazonaws.com";

/** 7 つの Deny のうち、Action を列挙する文。鍵は Sid から "Deny" を除いたもの。 */
export const SEVEN_DENY_ACTIONS = {
  TrailTamper: [
    "cloudtrail:StopLogging",
    "cloudtrail:DeleteTrail",
    "cloudtrail:UpdateTrail",
    "cloudtrail:PutEventSelectors",
    "cloudtrail:DeleteEventDataStore",
    "cloudtrail:UpdateEventDataStore",
    "cloudtrail:StopEventDataStoreIngestion",
  ],
  RoleChaining: [
    "sts:AssumeRole",
    "sts:AssumeRoleWithWebIdentity",
    "sts:AssumeRoleWithSAML",
    "sts:AssumeRoot",
    "sts:GetFederationToken",
    "sts:GetSessionToken",
    "sts:GetWebIdentityToken",
  ],
  IdentityCreation: [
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
  SsmParameterRead: [
    "ssm:GetParameter",
    "ssm:GetParameters",
    "ssm:GetParametersByPath",
    "ssm:GetParameterHistory",
    "ssm:PutResourcePolicy",
    "ssm:DeleteResourcePolicy",
  ],
  SecretsManagerRead: [
    "secretsmanager:GetSecretValue",
    "secretsmanager:BatchGetSecretValue",
    "secretsmanager:PutResourcePolicy",
    "secretsmanager:DeleteResourcePolicy",
    "secretsmanager:AssociateCrossAccountReplica",
  ],
  IrreversiblePurchase: [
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
  KmsKeyDestroyAndPolicy: [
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
  SecretWriteDelete: [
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
  SsmParameterTagChange: ["ssm:AddTagsToResource", "ssm:RemoveTagsFromResource"],
} as const;

const FLOOR_DENIES: PolicyDocument = {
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
};

/** IAM の意味を変えない違い（鍵の順、配列の順）をそろえる。期待値との比較に使う。 */
export function normalizeJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(normalizeJson).sort().join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "undefined";
  const entries = Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${JSON.stringify(k)}:${normalizeJson(v)}`);
  return `{${entries.join(",")}}`;
}

const list = (value: string): string[] => (value === "" ? [] : value.split(","));

/** テンプレートの全パラメーター（既定値を含む）から設定を作る。 */
export function iamSettings(
  parameters: Readonly<Record<string, string>>,
  context: TemplateContext,
): IamSettings {
  const p = (name: string): string => {
    const value = parameters[name];
    if (value === undefined) throw new Error(`パラメーターが無い: ${name}`);
    return value;
  };
  const stackSetName = p("StackSetName");
  const revoke = p("RevokeIssuedBefore");
  return {
    partition: context.partition,
    accountId: context.accountId,
    stackName: context.stackName,
    cloudflareAccountId: p("CloudflareAccountId"),
    workerId: p("McpWorkerId"),
    rolePath: p("RolePath"),
    roleNames: {
      relay: p("RelayRoleName"),
      readonly: p("ReadOnlyTeamRoleName"),
      poweruser: p("PowerUserTeamRoleName"),
    },
    audiences: { readonly: p("ReadOnlyAudience"), poweruser: p("PowerUserAudience") },
    sourceIdentityPatterns: list(p("AllowedSourceIdentities")),
    readonlyTeams: list(p("ReadOnlyAllowedTeams")),
    ...(p("EnablePowerUser") === "true"
      ? {
          poweruser: {
            teams: list(p("PowerUserAllowedTeams")),
            passableEcsTaskRoleArns: list(p("PowerUserPassableEcsTaskRoleArns")),
            passableBedrockServiceRoleArns: list(p("PowerUserPassableBedrockServiceRoleArns")),
          },
        }
      : {}),
    ...(p("EmailStackExists") === "true"
      ? {
          emailStack: {
            stackName: p("EmailStackName"),
            readOnlyRoleName: p("EmailReadOnlyRoleName"),
            debugRoleName: p("EmailDebugRoleName"),
            issuerHost: p("EmailIssuerHost"),
          },
        }
      : {}),
    ...(stackSetName === "" ? {} : { stackSetName }),
    relayStop: p("RelayStop") as RelayStop,
    ...(revoke === "" ? {} : { revokeIssuedBefore: revoke }),
  };
}

const document = (...Statement: PolicyStatement[]): PolicyDocument => ({
  Version: "2012-10-17",
  Statement,
});

function sevenDenies(s: IamSettings): PolicyDocument {
  const iam = `arn:${s.partition}:iam::${s.accountId}`;
  const cfn = `arn:${s.partition}:cloudformation:*:${s.accountId}`;
  const email = s.emailStack;
  const listed = (name: keyof typeof SEVEN_DENY_ACTIONS): PolicyStatement => ({
    Sid: `Deny${name}`,
    Effect: "Deny",
    Action: [...SEVEN_DENY_ACTIONS[name]],
    Resource: "*",
  });
  return document(
    {
      Sid: "DenyOutsideAwsMcp",
      Effect: "Deny",
      NotAction: ["sts:GetScopedCredentials"],
      Resource: "*",
      Condition: { StringNotEquals: { "aws:CalledViaAWSMCP": MCP_SERVER } },
    },
    {
      Sid: "DenyAwsbridgeIamWrite",
      Effect: "Deny",
      NotAction: ["iam:Get*", "iam:List*"],
      Resource: [
        `${iam}:role/${s.rolePath}/*`,
        `${iam}:policy/${s.rolePath}/*`,
        `${iam}:oidc-provider/oidc.cloudflare.com/accounts/${s.cloudflareAccountId}`,
        ...(email
          ? [
              `${iam}:role/${email.readOnlyRoleName}`,
              `${iam}:role/${email.debugRoleName}`,
              `${iam}:oidc-provider/${email.issuerHost}`,
            ]
          : []),
      ],
    },
    {
      Sid: "DenyAwsbridgeStackWrite",
      Effect: "Deny",
      NotAction: [
        "cloudformation:Describe*",
        "cloudformation:Get*",
        "cloudformation:List*",
        "cloudformation:Detect*",
      ],
      Resource: [
        `${cfn}:stack/${s.stackName}/*`,
        ...(email ? [`${cfn}:stack/${email.stackName}/*`] : []),
        ...(s.stackSetName
          ? [`${cfn}:stack/StackSet-${s.stackSetName}-*/*`, `${cfn}:stackset/${s.stackSetName}:*`]
          : []),
      ],
    },
    listed("TrailTamper"),
    listed("RoleChaining"),
    listed("IdentityCreation"),
    listed("SsmParameterRead"),
    listed("SecretsManagerRead"),
    listed("IrreversiblePurchase"),
    listed("KmsKeyDestroyAndPolicy"),
    listed("SecretWriteDelete"),
    {
      ...listed("SsmParameterTagChange"),
      Resource: `arn:${s.partition}:ssm:*:${s.accountId}:parameter/*`,
    },
  );
}

const STOP = document({
  Sid: "DenyAllWhenRelayStop",
  Effect: "Deny",
  Action: "*",
  Resource: "*",
});

const revokeDocument = (before: string) =>
  document(
    {
      Sid: "DenyTokensIssuedBefore",
      Effect: "Deny",
      Action: "*",
      Resource: "*",
      Condition: { DateLessThan: { "aws:TokenIssueTime": before } },
    },
    {
      Sid: "DenyTokensWithoutIssueTime",
      Effect: "Deny",
      Action: "*",
      Resource: "*",
      Condition: { Null: { "aws:TokenIssueTime": "true" } },
    },
  );

function passRoleDocument(s: IamSettings): PolicyDocument | undefined {
  const allow = (Sid: string, arns: string[], service: string): PolicyStatement[] =>
    arns.length === 0
      ? []
      : [
          {
            Sid,
            Effect: "Allow",
            Action: "iam:PassRole",
            Resource: arns,
            Condition: {
              StringEquals: {
                "aws:CalledViaAWSMCP": MCP_SERVER,
                "iam:PassedToService": service,
              },
            },
          },
        ];
  const statements = [
    ...allow(
      "PassRoleForEcsRunTask",
      s.poweruser?.passableEcsTaskRoleArns ?? [],
      "ecs-tasks.amazonaws.com",
    ),
    ...allow(
      "PassRoleForBedrockJobs",
      s.poweruser?.passableBedrockServiceRoleArns ?? [],
      "bedrock.amazonaws.com",
    ),
  ];
  if (statements.length === 0) return undefined;
  return document(...statements, {
    Sid: "DenyPassRoleOutsideAccount",
    Effect: "Deny",
    Action: "iam:PassRole",
    NotResource: `arn:${s.partition}:iam::${s.accountId}:role/*`,
  });
}

export function expectedIam(s: IamSettings): ExpectedIam {
  const iam = `arn:${s.partition}:iam::${s.accountId}`;
  const kinds: RoleKind[] = s.poweruser ? ["readonly", "poweruser"] : ["readonly"];
  const audKey = `oidc.cloudflare.com/accounts/${s.cloudflareAccountId}:aud`;
  const subKey = `oidc.cloudflare.com/accounts/${s.cloudflareAccountId}:sub`;
  const roleArn = (name: string) => `${iam}:role/${s.rolePath}/${name}`;
  const teamArns = kinds.map((k) => roleArn(s.roleNames[k]));
  const stopped = (kind: RoleKind) => s.relayStop === "chain" || s.relayStop === kind;

  /** 停止と失効は、専用の名前のポリシーを足す。 */
  const emergency = (stop: boolean): Record<string, PolicyDocument> => ({
    ...(stop ? { [POLICY_NAMES.stop]: STOP } : {}),
    ...(s.revokeIssuedBefore
      ? { [POLICY_NAMES.revoke]: revokeDocument(s.revokeIssuedBefore) }
      : {}),
  });
  const role = (
    name: string,
    rest: Omit<ExpectedRole, "name" | "path" | "maxSessionDuration">,
  ) => ({
    name,
    path: `/${s.rolePath}/`,
    maxSessionDuration: MAX_SESSION_SECONDS,
    ...rest,
  });

  const relay = role(s.roleNames.relay, {
    trust: document({
      Sid: "RelayFromMcpWorker",
      Effect: "Allow",
      Principal: {
        Federated: `${iam}:oidc-provider/oidc.cloudflare.com/accounts/${s.cloudflareAccountId}`,
      },
      Action: "sts:AssumeRoleWithWebIdentity",
      Condition: {
        StringEquals: {
          [audKey]: kinds.map((k) => s.audiences[k]),
          [subKey]: `worker:${s.workerId}`,
        },
      },
    }),
    managedPolicyArns: [],
    inline: {
      [POLICY_NAMES.relay]: document(
        {
          Sid: "AssumeSameAccountTeamRoles",
          Effect: "Allow",
          Action: ASSUME_ACTIONS,
          Resource: teamArns,
        },
        {
          Sid: "DenyAssumeOutsideApproved",
          Effect: "Deny",
          Action: ASSUME_ACTIONS,
          NotResource: teamArns,
        },
        { Sid: "DenyOtherThanAssume", Effect: "Deny", NotAction: ASSUME_ACTIONS, Resource: "*" },
        ...kinds.map(
          (k): PolicyStatement => ({
            Sid: `Deny${k === "readonly" ? "Readonly" : "Poweruser"}RoleForOtherAud`,
            Effect: "Deny",
            Action: ASSUME_ACTIONS,
            Resource: roleArn(s.roleNames[k]),
            Condition: { StringNotEquals: { [audKey]: s.audiences[k] } },
          }),
        ),
      ),
      ...emergency(s.relayStop === "chain"),
    },
  });

  const teamRole = (
    kind: RoleKind,
    teams: string[],
    managed: string,
    extra: Record<string, PolicyDocument>,
  ) =>
    role(s.roleNames[kind], {
      trust: document({
        Sid: `AwsbridgeTeamViaRelay${kind === "readonly" ? "Readonly" : "Poweruser"}`,
        Effect: "Allow",
        Principal: { AWS: roleArn(s.roleNames.relay) },
        Action: ASSUME_ACTIONS,
        Condition: {
          StringEquals: { [audKey]: s.audiences[kind], "aws:RequestTag/awsbridge_team": teams },
          "ForAllValues:StringEquals": { "aws:TagKeys": ["awsbridge_team"] },
          StringLike: {
            "sts:SourceIdentity": s.sourceIdentityPatterns,
            "sts:RoleSessionName": "awsbridge-*",
          },
          Null: { "aws:RequestTag/awsbridge_team": "false", "sts:SourceIdentity": "false" },
        },
      }),
      managedPolicyArns: [`arn:${s.partition}:iam::aws:policy/${managed}`],
      inline: {
        [POLICY_NAMES.denies]: sevenDenies(s),
        ...extra,
        ...emergency(stopped(kind)),
      },
    });

  const readonly = teamRole("readonly", s.readonlyTeams, "ReadOnlyAccess", {
    [POLICY_NAMES.getScopedCredentials]: document({
      Sid: "AllowGetScopedCredentials",
      Effect: "Allow",
      Action: "sts:GetScopedCredentials",
      Resource: "*",
    }),
  });

  const passRole = passRoleDocument(s);
  const poweruser = s.poweruser
    ? teamRole("poweruser", s.poweruser.teams, "PowerUserAccess", {
        ...(passRole ? { [POLICY_NAMES.passRole]: passRole } : {}),
        ...(s.floorDenies === false ? {} : { [POLICY_NAMES.floorDenies]: FLOOR_DENIES }),
      })
    : undefined;

  return {
    ...(s.relayStop === "chain"
      ? {}
      : {
          provider: {
            url: `https://oidc.cloudflare.com/accounts/${s.cloudflareAccountId}`,
            clientIds: kinds.map((k) => s.audiences[k]),
          },
        }),
    roles: { relay, readonly, ...(poweruser ? { poweruser } : {}) },
  };
}
