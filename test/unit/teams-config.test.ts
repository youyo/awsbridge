import { describe, expect, it } from "vitest";
import { parseTeamsBundle, TeamsConfigError } from "../../src/teams/config";
import {
  DEFAULT_ACCOUNT_LIMITS,
  DENY_OUTSIDE_AWS_MCP_STATEMENT,
  READONLY_CHILD_POLICY,
} from "../../src/teams/constants";

const ACCOUNT = "111122223333";
const role = (name: string, id = ACCOUNT) => `arn:aws:iam::${id}:role/awsbridge/${name}`;
const policyOf = (statements: unknown[]) =>
  JSON.stringify({ Version: "2012-10-17", Statement: statements });
const allow = (action: unknown = ["logs:GetLogEvents"], resource: unknown = "*") => ({
  Effect: "Allow",
  Action: action,
  Resource: resource,
});
const POLICY = policyOf([allow(), DENY_OUTSIDE_AWS_MCP_STATEMENT]);

// biome-ignore lint/suspicious/noExplicitAny: 壊した形を作るために任意の型で扱う
type Any = any;

function valid(): Any {
  return {
    formatVersion: 1,
    accounts: {
      "prod-app": {
        relayRoleArn: role("awsbridge-relay"),
        roleArns: { readonly: role("team-ro"), poweruser: role("team-pu") },
        targetRegion: "ap-northeast-1",
        limits: { ...DEFAULT_ACCOUNT_LIMITS },
      },
      "stg-web": {
        relayRoleArn: role("awsbridge-relay", "444455556666"),
        roleArns: { readonly: role("team-ro", "444455556666") },
        limits: { ...DEFAULT_ACCOUNT_LIMITS },
      },
    },
    profiles: {
      "debug-x": {
        role: "poweruser",
        description: "調べる",
        durationSeconds: 300,
        flags: ["cost"],
        policies: { "prod-app": POLICY },
      },
    },
    teams: {
      "team-a": {
        access: { accountId: "cf-account", appId: "app-a", aud: "aud-a", policyId: "policy-a" },
        configVersion: "a".repeat(64),
        default: "prod-app_readonly",
        grants: { "prod-app": ["readonly", "debug-x"], "stg-web": ["readonly"] },
      },
      "team-b": {
        access: { accountId: "cf-account", appId: "app-b", aud: "aud-b", policyId: "policy-b" },
        configVersion: "b".repeat(64),
        default: "stg-web_readonly",
        grants: { "stg-web": ["readonly"] },
      },
    },
  };
}

describe("parseTeamsBundle（正しい形）", () => {
  it("受け付けて、同じ中身を返す", () => {
    expect(parseTeamsBundle(valid())).toEqual(valid());
  });
  it("空の設定（チームなし）を受け付ける", () => {
    const empty = { formatVersion: 1, accounts: {}, profiles: {}, teams: {} };
    expect(parseTeamsBundle(empty)).toEqual(empty);
  });
  it("返した対応表は、Object の組み込みの名前を持たない", () => {
    const b = parseTeamsBundle(valid());
    expect(b.teams.constructor).toBeUndefined();
    expect(b.accounts.constructor).toBeUndefined();
    expect(b.profiles.constructor).toBeUndefined();
    expect(b.teams["team-a"]?.grants.constructor).toBeUndefined();
    expect(b.profiles["debug-x"]?.policies.constructor).toBeUndefined();
  });
  it("入力を後から書き換えても、返した値は変わらない", () => {
    const raw = valid();
    const b = parseTeamsBundle(raw);
    raw.teams["team-a"].grants["prod-app"].push("other");
    raw.accounts["prod-app"].roleArns.readonly = "x";
    expect(b).toEqual(valid());
  });
});

const A = (b: Any) => b.accounts["prod-app"];
const P = (b: Any) => b.profiles["debug-x"];
const T = (b: Any) => b.teams["team-a"];
const policy = (b: Any, text: string) => {
  P(b).policies["prod-app"] = text;
};

const BROKEN: [string, (b: Any) => unknown][] = [
  [
    "formatVersion が違う",
    (b) => {
      b.formatVersion = 2;
    },
  ],
  [
    "teams が無い",
    (b) => {
      delete b.teams;
    },
  ],
  [
    "一番上の未知の鍵",
    (b) => {
      b.extra = 1;
    },
  ],
  [
    "アカウントの別名の形",
    (b) => {
      b.accounts.Prod_App = A(b);
    },
  ],
  [
    "アカウントの未知の鍵",
    (b) => {
      A(b).values = {};
    },
  ],
  [
    "中継ロールの ARN の形",
    (b) => {
      A(b).relayRoleArn = "arn:aws:iam::1:role/x";
    },
  ],
  [
    "readonly のロールが無い",
    (b) => {
      delete A(b).roleArns.readonly;
    },
  ],
  [
    "別のアカウントのロール",
    (b) => {
      A(b).roleArns.readonly = role("team-ro", "999999999999");
    },
  ],
  [
    "readonly と poweruser が同じロール",
    (b) => {
      A(b).roleArns.poweruser = A(b).roleArns.readonly;
    },
  ],
  [
    "2 つの別名が同じアカウント",
    (b) => {
      b.accounts["stg-web"] = structuredClone(A(b));
    },
  ],
  [
    "targetRegion の形",
    (b) => {
      A(b).targetRegion = "tokyo";
    },
  ],
  [
    "limits が欠ける",
    (b) => {
      delete A(b).limits.burst;
    },
  ],
  [
    "limits が 0",
    (b) => {
      A(b).limits.queueMax = 0;
    },
  ],
  [
    "limits が整数でない",
    (b) => {
      A(b).limits.burst = 1.5;
    },
  ],
  [
    "ratePerSecond が 9 を超える",
    (b) => {
      A(b).limits.ratePerSecond = 10;
    },
  ],
  [
    "concurrency が 90 を超える",
    (b) => {
      A(b).limits.concurrency = 91;
    },
  ],
  [
    "readonly という名前の用途",
    (b) => {
      b.profiles.readonly = P(b);
    },
  ],
  [
    "用途の role が readonly",
    (b) => {
      P(b).role = "readonly";
    },
  ],
  [
    "description が空",
    (b) => {
      P(b).description = "";
    },
  ],
  [
    "期間が 0",
    (b) => {
      P(b).durationSeconds = 0;
    },
  ],
  [
    "期間が 601",
    (b) => {
      P(b).durationSeconds = 601;
    },
  ],
  [
    "未知の flag",
    (b) => {
      P(b).flags = ["admin"];
    },
  ],
  [
    "Policy が JSON でない",
    (b) => {
      policy(b, "{");
    },
  ],
  [
    "Policy が圧縮されていない",
    (b) => {
      policy(b, JSON.stringify(JSON.parse(POLICY), null, 2));
    },
  ],
  [
    "Policy が 2,048 文字を超える",
    (b) => {
      policy(b, policyOf([allow([`logs:${"A".repeat(2048)}`]), DENY_OUTSIDE_AWS_MCP_STATEMENT]));
    },
  ],
  [
    "Policy に AWS が受けない文字",
    (b) => {
      policy(b, policyOf([allow(undefined, "arn:aws:s3:::あ"), DENY_OUTSIDE_AWS_MCP_STATEMENT]));
    },
  ],
  [
    "固定の Deny が無い",
    (b) => {
      policy(b, policyOf([allow()]));
    },
  ],
  [
    "固定の Deny が最後でない",
    (b) => {
      policy(b, policyOf([DENY_OUTSIDE_AWS_MCP_STATEMENT, allow()]));
    },
  ],
  [
    "固定の Deny が書き換わっている",
    (b) => {
      policy(b, policyOf([allow(), { ...DENY_OUTSIDE_AWS_MCP_STATEMENT, Action: "s3:*" }]));
    },
  ],
  [
    "固定の Deny だけ",
    (b) => {
      policy(b, policyOf([DENY_OUTSIDE_AWS_MCP_STATEMENT]));
    },
  ],
  [
    "readonly の固定の Policy を使う",
    (b) => {
      policy(b, READONLY_CHILD_POLICY);
    },
  ],
  [
    "Allow の Action に *",
    (b) => {
      policy(b, policyOf([allow(["s3:Get*"]), DENY_OUTSIDE_AWS_MCP_STATEMENT]));
    },
  ],
  [
    "Allow の Action に ?",
    (b) => {
      policy(b, policyOf([allow(["s3:GetObjec?"]), DENY_OUTSIDE_AWS_MCP_STATEMENT]));
    },
  ],
  [
    "Allow の Action が文字列の *",
    (b) => {
      policy(b, policyOf([allow("*"), DENY_OUTSIDE_AWS_MCP_STATEMENT]));
    },
  ],
  [
    "Allow に NotAction",
    (b) => {
      policy(
        b,
        policyOf([
          { Effect: "Allow", NotAction: ["s3:GetObject"], Resource: "*" },
          DENY_OUTSIDE_AWS_MCP_STATEMENT,
        ]),
      );
    },
  ],
  [
    "Policy の Version が違う",
    (b) => {
      policy(b, POLICY.replace("2012-10-17", "2008-10-17"));
    },
  ],
  [
    "用途の policies に無いアカウントの別名",
    (b) => {
      P(b).policies.other = POLICY;
    },
  ],
  [
    "poweruser のロールが無いアカウントの policies",
    (b) => {
      P(b).policies["stg-web"] = POLICY;
    },
  ],
  [
    "チーム ID の形",
    (b) => {
      b.teams["Team A"] = T(b);
    },
  ],
  [
    "チームの未知の鍵",
    (b) => {
      T(b).emailOverlapAccepted = { reason: "x" };
    },
  ],
  [
    "aud が空",
    (b) => {
      T(b).access.aud = "";
    },
  ],
  [
    "aud がチームの間で重なる",
    (b) => {
      T(b).access.aud = "aud-b";
    },
  ],
  [
    "appId がチームの間で重なる",
    (b) => {
      T(b).access.appId = "app-b";
    },
  ],
  [
    "policyId がチームの間で重なる",
    (b) => {
      T(b).access.policyId = "policy-b";
    },
  ],
  [
    "configVersion の形",
    (b) => {
      T(b).configVersion = "v1";
    },
  ],
  [
    "grants のアカウントが定義に無い",
    (b) => {
      T(b).grants.other = ["readonly"];
    },
  ],
  [
    "grants の用途が定義に無い",
    (b) => {
      T(b).grants["prod-app"].push("nothing");
    },
  ],
  [
    "grants の用途が Object の名前",
    (b) => {
      T(b).grants["prod-app"].push("constructor");
    },
  ],
  [
    "grants の用途が重なる",
    (b) => {
      T(b).grants["prod-app"].push("readonly");
    },
  ],
  [
    "grants のアカウントに readonly が無い",
    (b) => {
      T(b).grants["prod-app"] = ["debug-x"];
    },
  ],
  [
    "用途にそのアカウントの Policy が無い",
    (b) => {
      T(b).grants["stg-web"].push("debug-x");
    },
  ],
  [
    "default が readonly でない",
    (b) => {
      T(b).default = "prod-app_debug-x";
    },
  ],
  [
    "default が与えていないアカウント",
    (b) => {
      b.teams["team-b"].default = "prod-app_readonly";
    },
  ],
];

describe("parseTeamsBundle（壊れた生成物を拒否する）", () => {
  it.each(BROKEN)("%s", (_, breakIt) => {
    const b = valid();
    breakIt(b);
    expect(() => parseTeamsBundle(b)).toThrow(TeamsConfigError);
  });

  it.each([undefined, null, "", "{}", 1, []])("形が違う %j", (raw) => {
    expect(() => parseTeamsBundle(raw)).toThrow(TeamsConfigError);
  });

  it("エラー文に ARN・アカウント ID・email を出さない", () => {
    for (const [, breakIt] of BROKEN) {
      const b = valid();
      breakIt(b);
      try {
        parseTeamsBundle(b);
      } catch (e) {
        expect((e as Error).message).not.toMatch(/arn:|\d{12}|@/);
      }
    }
    const keyed = valid();
    keyed["someone@example.com"] = 1;
    keyed.accounts["111122223333"] = { bad: true };
    expect(() => parseTeamsBundle(keyed)).toThrow(TeamsConfigError);
    try {
      parseTeamsBundle(keyed);
    } catch (e) {
      expect((e as Error).message).not.toMatch(/arn:|\d{12}|@/);
    }
  });
});
