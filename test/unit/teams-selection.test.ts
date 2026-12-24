import { describe, expect, it } from "vitest";
import { DEFAULT_ACCOUNT_LIMITS } from "../../src/teams/constants";
import { listTeamProfiles, resolveTarget } from "../../src/teams/selection";
import type { TeamsBundle } from "../../src/teams/types";

const arn = (account: string, name: string) => `arn:aws:iam::${account}:role/awsbridge/${name}`;
const A = "111122223333";
const B = "444455556666";
const POLICY_APP = '{"Version":"2012-10-17","Statement":[{"Sid":"app"}]}';
const POLICY_WEB = '{"Version":"2012-10-17","Statement":[{"Sid":"web"}]}';

const access = (id: string) => ({
  accountId: "cf-account",
  appId: `app-${id}`,
  aud: `aud-${id}`,
  policyId: `policy-${id}`,
});

const bundle = (): TeamsBundle => ({
  formatVersion: 1,
  accounts: {
    "prod-app": {
      relayRoleArn: arn(A, "relay"),
      roleArns: { readonly: arn(A, "readonly"), poweruser: arn(A, "poweruser") },
      targetRegion: "ap-northeast-1",
      limits: { ...DEFAULT_ACCOUNT_LIMITS, ratePerSecond: 4 },
    },
    "stg-web": {
      relayRoleArn: arn(B, "relay"),
      roleArns: { readonly: arn(B, "readonly") },
      limits: { ...DEFAULT_ACCOUNT_LIMITS },
    },
  },
  profiles: {
    "athena-query": {
      role: "poweruser",
      description: "Athena のクエリを実行する",
      durationSeconds: 600,
      flags: ["cost"],
      policies: { "prod-app": POLICY_APP },
    },
    "ecs-deploy": {
      role: "poweruser",
      description: "ECS に配る",
      durationSeconds: 300,
      flags: [],
      policies: { "prod-app": POLICY_WEB },
    },
  },
  teams: {
    "team-a": {
      access: access("a"),
      configVersion: "v-a",
      default: "prod-app_readonly",
      grants: { "stg-web": ["readonly"], "prod-app": ["readonly", "athena-query"] },
    },
    "team-b": {
      access: access("b"),
      configVersion: "v-b",
      default: "prod-app_readonly",
      grants: { "prod-app": ["readonly", "ecs-deploy"] },
    },
  },
});

/** 設定を壊すテスト用に、無いことを許さず取り出す。 */
function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error("missing fixture entry");
  return v;
}
const athena = (b: TeamsBundle) => must(b.profiles["athena-query"]);
const prodApp = (b: TeamsBundle) => must(b.accounts["prod-app"]);

const call = (args?: unknown, name = "aws___call_aws", id: number = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, ...(args === undefined ? {} : { arguments: args }) },
});
const use = (aws_profile: unknown, id = 1) => call({ aws_profile }, "aws___call_aws", id);

const defaultTarget = {
  accountAlias: "prod-app",
  relayRoleArn: arn(A, "relay"),
  roleArn: arn(A, "readonly"),
  targetRegion: "ap-northeast-1",
  limits: { ...DEFAULT_ACCOUNT_LIMITS, ratePerSecond: 4 },
  profile: { roleKind: "readonly", name: "readonly" },
};
const unknown = { kind: "error", code: "unknown_aws_profile" };
const invalid = { kind: "error", code: "invalid_aws_profile" };
const batchError = { kind: "error", code: "batch_not_supported" };

describe("resolveTarget: 解決", () => {
  it("省略はチームの default（readonly。Policy を持たない）", () => {
    expect(resolveTarget(bundle(), "team-a", call({ x: 1 }))).toEqual({
      kind: "target",
      target: defaultTarget,
    });
  });

  it("tools/call 以外・読めない本文は default", () => {
    for (const rpc of [
      undefined,
      null,
      "text",
      [],
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]) {
      expect(resolveTarget(bundle(), "team-a", rpc), JSON.stringify(rpc)).toEqual({
        kind: "target",
        target: defaultTarget,
      });
    }
  });

  it("用途の指定は poweruser のロールと、そのアカウントの Policy と期間になる", () => {
    expect(resolveTarget(bundle(), "team-a", use("prod-app_athena-query"))).toEqual({
      kind: "target",
      target: {
        ...defaultTarget,
        roleArn: arn(A, "poweruser"),
        profile: {
          roleKind: "poweruser",
          name: "athena-query",
          policy: POLICY_APP,
          durationSeconds: 600,
        },
      },
    });
  });

  it("targetRegion の無いアカウントは targetRegion を持たない", () => {
    const s = resolveTarget(bundle(), "team-a", use("stg-web_readonly"));
    expect(s.kind).toBe("target");
    if (s.kind !== "target") return;
    expect(s.target.accountAlias).toBe("stg-web");
    expect(s.target.roleArn).toBe(arn(B, "readonly"));
    expect("targetRegion" in s.target).toBe(false);
  });
});

describe("resolveTarget: aws_profile を上流へ送らない", () => {
  it("単独の tools/call から取り除く（ほかの引数は残る）", () => {
    const rpc = call({ aws_profile: "prod-app_athena-query", x: 1 });
    resolveTarget(bundle(), "team-a", rpc);
    expect(rpc.params.arguments).toEqual({ x: 1 });
  });

  it("どのツール名でも、名前が無くても取り除く", () => {
    for (const rpc of [
      call({ aws_profile: "prod-app_readonly" }, "anything"),
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: { aws_profile: "x" } } },
      { method: "tools/call", params: { name: 1, arguments: { aws_profile: "x" } } },
    ]) {
      resolveTarget(bundle(), "team-a", rpc);
      expect(JSON.stringify(rpc)).not.toContain("aws_profile");
    }
  });

  it("誤りになるバッチでも、すべての tools/call から取り除く", () => {
    const rpc = [use("nope", 1), use("prod-app_readonly", 2), use("also_nope", 3)];
    resolveTarget(bundle(), "team-a", rpc);
    expect(JSON.stringify(rpc)).not.toContain("aws_profile");
  });
});

describe("resolveTarget: 拒否（default に落とさない）", () => {
  const malformed = [
    1,
    null,
    true,
    ["prod-app_readonly"],
    { name: "prod-app_readonly" },
    "",
    "prod-app",
    "prod-app_readonly_x",
    "Prod-App_readonly",
    "prod-app_readonly ",
    "prod-app_readonly\n",
    "_readonly",
    "prod-app_",
    `${"a".repeat(25)}_readonly`,
    `prod-app_${"a".repeat(25)}`,
    `${"a".repeat(40)}_${"b".repeat(40)}`,
  ];
  for (const tool of ["aws___call_aws", "aws___search_documentation", "other"]) {
    it(`形が違えば invalid_aws_profile（tool=${tool}）`, () => {
      for (const v of malformed) {
        expect(
          resolveTarget(bundle(), "team-a", call({ aws_profile: v }, tool)),
          JSON.stringify(v),
        ).toEqual(invalid);
      }
    });

    it(`割り当てに無ければ unknown_aws_profile（tool=${tool}）`, () => {
      for (const v of [
        "none_readonly",
        "prod-app_nothing",
        "prod-app_ecs-deploy", // ほかのチームの用途
        "stg-web_athena-query", // 別のアカウントにだけある用途
        "constructor_readonly",
        "prod-app_constructor",
        "prod-app_tostring",
      ]) {
        expect(resolveTarget(bundle(), "team-a", call({ aws_profile: v }, tool)), v).toEqual(
          unknown,
        );
      }
    });
  }

  it("ほかのチームの名前と、どこにも無い名前は同じ結果になる", () => {
    expect(resolveTarget(bundle(), "team-a", use("prod-app_ecs-deploy"))).toEqual(
      resolveTarget(bundle(), "team-a", use("prod-app_no-such")),
    );
  });

  it("未知のチームは拒否（名前を指定しても、省略しても）", () => {
    for (const team of ["team-x", "constructor", "__proto__"]) {
      expect(resolveTarget(bundle(), team, call()), team).toEqual(unknown);
      expect(resolveTarget(bundle(), team, use("prod-app_readonly")), team).toEqual(unknown);
    }
  });

  it("壊れた設定は default や readonly に落とさず拒否する", () => {
    const cases: [string, (b: TeamsBundle) => void][] = [
      [
        "Policy が無い",
        (b) => {
          athena(b).policies = {};
        },
      ],
      [
        "Policy が空",
        (b) => {
          athena(b).policies["prod-app"] = "";
        },
      ],
      [
        "poweruser のロールが無い",
        (b) => {
          delete prodApp(b).roleArns.poweruser;
        },
      ],
      [
        "用途の定義が無い",
        (b) => {
          delete b.profiles["athena-query"];
        },
      ],
      [
        "アカウントが無い",
        (b) => {
          delete b.accounts["prod-app"];
        },
      ],
    ];
    for (const [label, broke] of cases) {
      const b = bundle();
      broke(b);
      expect(resolveTarget(b, "team-a", use("prod-app_athena-query")), label).toEqual(unknown);
    }
  });

  it("default が readonly でなければ、省略した要求を拒否する", () => {
    const b = bundle();
    must(b.teams["team-a"]).default = "prod-app_athena-query";
    expect(resolveTarget(b, "team-a", call())).toEqual(unknown);
  });
});

describe("resolveTarget: バッチ", () => {
  it("同じ名前にそろっていれば通す（省略は default と同じ）", () => {
    expect(resolveTarget(bundle(), "team-a", [use("prod-app_readonly", 1), call({})])).toEqual({
      kind: "target",
      target: defaultTarget,
    });
    const s = resolveTarget(bundle(), "team-a", [
      use("prod-app_athena-query", 1),
      use("prod-app_athena-query", 2),
    ]);
    expect(s.kind).toBe("target");
  });

  it("名前が分かれたら batch_not_supported（省略は default と数える）", () => {
    for (const rpc of [
      [use("prod-app_athena-query", 1), use("stg-web_readonly", 2)],
      [use("prod-app_athena-query", 1), call({})],
    ]) {
      expect(resolveTarget(bundle(), "team-a", rpc)).toEqual(batchError);
    }
  });

  it("tools/call でない要素も default と数える（用途の権限で送らない）", () => {
    for (const other of [
      { jsonrpc: "2.0", id: 2, method: "resources/read" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]) {
      expect(
        resolveTarget(bundle(), "team-a", [use("prod-app_athena-query"), other]),
        JSON.stringify(other),
      ).toEqual(batchError);
    }
  });

  it("list_aws_profiles を含むバッチは batch_not_supported", () => {
    expect(resolveTarget(bundle(), "team-a", [call({}, "list_aws_profiles")])).toEqual(batchError);
    expect(
      resolveTarget(bundle(), "team-a", [use("nope"), call({}, "list_aws_profiles", 2)]),
    ).toEqual(batchError);
  });

  it("誤った名前が混じれば、その誤りを返す", () => {
    expect(resolveTarget(bundle(), "team-a", [call({}), use("none_readonly", 2)])).toEqual(unknown);
    expect(resolveTarget(bundle(), "team-a", [call({}), use(5, 2)])).toEqual(invalid);
  });
});

describe("listTeamProfiles", () => {
  it("default を先頭に、そのチームに割り当てた分だけを返す", () => {
    expect(listTeamProfiles(bundle(), "team-a")).toEqual({
      default: "prod-app_readonly",
      profiles: [
        {
          name: "prod-app_readonly",
          account: "prod-app",
          profile: "readonly",
          role: "readonly",
          description: "読み取りだけ（ReadOnlyAccess）",
        },
        {
          name: "stg-web_readonly",
          account: "stg-web",
          profile: "readonly",
          role: "readonly",
          description: "読み取りだけ（ReadOnlyAccess）",
        },
        {
          name: "prod-app_athena-query",
          account: "prod-app",
          profile: "athena-query",
          role: "poweruser",
          description: "Athena のクエリを実行する",
          flags: ["cost"],
        },
      ],
    });
  });

  it("ARN・アカウント ID・Policy・ほかのチームの用途を含まない", () => {
    const text = JSON.stringify(listTeamProfiles(bundle(), "team-a"));
    for (const s of ["arn:", A, B, "Statement", "ecs-deploy", "aud-a"]) {
      expect(text).not.toContain(s);
    }
  });

  it("一覧の名前はすべて選択でき、選択できない名前は載らない", () => {
    const b = bundle();
    for (const p of listTeamProfiles(b, "team-a").profiles) {
      expect(resolveTarget(b, "team-a", use(p.name)).kind, p.name).toBe("target");
    }
    athena(b).policies = {};
    expect(listTeamProfiles(b, "team-a").profiles.map((p) => p.name)).toEqual([
      "prod-app_readonly",
      "stg-web_readonly",
    ]);
  });

  it("返した flags を書き換えても設定は変わらない", () => {
    const b = bundle();
    listTeamProfiles(b, "team-a").profiles[2]?.flags?.push("delete");
    expect(b.profiles["athena-query"]?.flags).toEqual(["cost"]);
  });

  it("未知のチームは例外（一覧を作らない）", () => {
    for (const team of ["team-x", "constructor"]) {
      expect(() => listTeamProfiles(bundle(), team), team).toThrow("unknown team");
    }
  });
});
