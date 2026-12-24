// mise run teams:diff。変更前と後の設定から、権限の増減の表を作る。「増」の各種と、値を出さないことを見る。
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { TeamsSources } from "../../scripts/teams/lib/build";
import { diffTeams, renderDiff } from "../../scripts/teams/lib/diff";
import {
  type Any,
  accessSnapshot,
  CF_ACCOUNT,
  cleanup,
  EXAMPLE_DIR,
  MEMBERS,
  snapshot,
  sources,
  tmp,
  writeSnapshot,
} from "./teams-snapshot-fixture";

afterAll(cleanup);

const root = new URL("../../", import.meta.url).pathname;

/** 例の設定を変えた後との差分。 */
function diff(after: (s: Any) => void, before: (s: Any) => void = () => {}) {
  const a = sources() as Any;
  const b = sources() as Any;
  before(a);
  after(b);
  return diffTeams(a as TeamsSources, b as TeamsSources);
}
const rows = (d: ReturnType<typeof diffTeams>, kind: string) =>
  d.rows
    .filter((r) => r.kind === kind)
    .map((r) => [r.team ?? "-", r.account ?? "-", r.profile ?? "-", r.change].join(" "));
const increases = (d: ReturnType<typeof diffTeams>) => rows(d, "増");
const decreases = (d: ReturnType<typeof diffTeams>) => rows(d, "減");

const athena = (s: Any) => s.profiles["athena-query"];
const firstAllow = (s: Any) => athena(s).policy.Statement[0];

describe("増減が無い", () => {
  it("同じ設定なら行が無く、承認は要らない", () => {
    const d = diff(() => {});
    expect(d.rows).toEqual([]);
    expect(d.increased).toBe(false);
    expect(renderDiff(d)).toContain("「増」は無い");
  });
});

describe("「増」", () => {
  it("割り当ての追加", () => {
    const d = diff(
      (s) => s.teams.teams["team-b"].grants["stg-web"],
      (s) => {
        s.teams.teams["team-a"].grants["prod-app"] = s.teams.teams["team-a"].grants[
          "prod-app"
        ].filter((n: string) => n !== "athena-query");
      },
    );
    expect(increases(d)).toEqual(["team-a prod-app athena-query 割り当ての追加"]);
    expect(d.increased).toBe(true);
    expect(renderDiff(d)).toContain("人のレビュー担当の承認が要る");
  });

  it("新しいチームは、割り当てと Access の対応の追加", () => {
    const d = diff(
      () => {},
      (s) => delete s.teams.teams["team-b"],
    );
    expect(increases(d)).toEqual([
      "team-b - - Access の対応の追加",
      "team-b stg-web readonly 割り当ての追加",
    ]);
  });

  it("Action の追加", () => {
    const d = diff((s) => firstAllow(s).Action.push("athena:DeleteNamedQuery"));
    expect(increases(d)).toEqual([
      "team-a prod-app athena-query Action の追加: athena:DeleteNamedQuery",
    ]);
  });

  it("Resource の追加（アカウント ID は伏せる）", () => {
    const d = diff((s) =>
      s.accounts["prod-app"].values.ATHENA_DATA_BUCKET_ARNS.push("arn:aws:s3:::example-more"),
    );
    expect(increases(d).join("\n")).toContain("Resource の追加: arn:aws:s3:::example-more");
    expect(renderDiff(d)).not.toMatch(/\d{12}/);
  });

  it("条件の変更は、比べて判断できないので増", () => {
    const d = diff((s) => {
      const statement = athena(s).policy.Statement.find((x: Any) => x.Condition);
      statement.Condition.StringLike["kms:ViaService"] = "s3.us-east-1.amazonaws.com";
    });
    expect(increases(d)).toEqual([
      "team-a prod-app athena-query 条件の変更: kms:Decrypt, kms:GenerateDataKey",
    ]);
  });

  it("Action と Resource の組み合わせの追加", () => {
    const d = diff((s) =>
      athena(s).policy.Statement.push({
        Effect: "Allow",
        Action: [firstAllow(s).Action[0]],
        Resource: "arn:aws:s3:::example-data",
      }),
    );
    expect(d.increased).toBe(true);
  });

  it("期間の延長と flags の追加", () => {
    const d = diff(
      (s) => {
        athena(s).durationSeconds = 600;
        athena(s).flags.execute = true;
      },
      (s) => {
        athena(s).durationSeconds = 300;
        athena(s).flags.execute = false;
      },
    );
    expect(increases(d)).toEqual([
      "team-a prod-app athena-query 期間の延長: 300 秒 → 600 秒",
      "team-a prod-app athena-query flags の追加: execute",
    ]);
  });

  it("enablePowerUser の true 化", () => {
    const d = diff((s) => {
      s.accounts["stg-web"].enablePowerUser = true;
    });
    expect(increases(d)).toEqual(["- stg-web - enablePowerUser が true になる"]);
  });

  it("許可パターンの追加。局所部を指定した形は伏せる", () => {
    const d = diff((s) => {
      s.relay.allowedSourceIdentityPatterns.push("*@example.org", "dave@example.net");
    });
    expect(increases(d)).toEqual([
      "- - - 許可パターンの追加: *@example.org",
      "- - - 許可パターンの追加: ***@example.net",
    ]);
    expect(renderDiff(d)).not.toContain("dave");
  });

  it("Access の対応の変更は、項目の名前だけを出す", () => {
    const d = diff((s) => {
      s.teams.teams["team-b"].access.policyId = "00000000-0000-4000-8000-0000000000ff";
    });
    expect(increases(d)).toEqual(["team-b - - Access の対応の変更: policyId"]);
    expect(renderDiff(d)).not.toContain("0000000000ff");
  });

  it("emailOverlapAccepted の追加", () => {
    const d = diff((s) => {
      s.teams.teams["team-b"].emailOverlapAccepted = { reason: "移行中" };
    });
    expect(increases(d)).toEqual(["team-b - - emailOverlapAccepted の追加"]);
  });

  it.each([
    [
      "limits の引き上げ",
      (s: Any) => {
        s.accounts["prod-app"].limits.ratePerSecond = 8;
      },
    ],
    [
      "アカウント ID の変更",
      (s: Any) => {
        s.accounts["stg-web"].accountId = "777788889999";
      },
    ],
    [
      "targetRegion の変更",
      (s: Any) => {
        s.accounts["prod-app"].targetRegion = "us-east-1";
      },
    ],
    [
      "accountRole の変更",
      (s: Any) => {
        s.accounts["stg-web"].accountRole = "management";
      },
    ],
    [
      "workerId の変更",
      (s: Any) => {
        s.relay.workerId = "another-worker";
      },
    ],
    [
      "ロール名の変更",
      (s: Any) => {
        s.relay.roleNames.readonly = "another-role";
      },
    ],
    [
      "aud の変更",
      (s: Any) => {
        s.relay.audiences.readonly = "another-aud";
      },
    ],
  ])("%s", (_, change) => {
    const d = diff(change);
    expect(d.increased, renderDiff(d)).toBe(true);
    expect(renderDiff(d)).not.toMatch(/\d{12}/);
  });

  it("退役した ID を外すのは増", () => {
    const d = diff((s) => {
      s.teams.retiredTeamIds = [];
    });
    expect(increases(d)).toEqual(["team-old - - 退役した ID の取り消し"]);
  });
});

describe("「減」と中立", () => {
  it("割り当て・Action・期間・limits・許可パターンを減らしても承認は要らない", () => {
    const d = diff(
      (s) => {
        delete s.teams.teams["team-a"].grants["stg-web"];
        delete s.teams.teams["team-a"].emailOverlapAccepted;
        firstAllow(s).Action.pop();
        athena(s).durationSeconds -= 1;
        s.accounts["prod-app"].limits.ratePerSecond = 2;
      },
      (s) => s.relay.allowedSourceIdentityPatterns.push("*@example.org"),
    );
    expect(d.increased, renderDiff(d)).toBe(false);
    const text = decreases(d).join("\n");
    for (const word of [
      "割り当ての削除",
      "Action の削除",
      "期間の短縮",
      "許可パターンの削除",
      "ratePerSecond",
      "emailOverlapAccepted の削除",
    ])
      expect(text).toContain(word);
  });

  it("default の変更は中立", () => {
    const d = diff((s) => {
      s.teams.teams["team-a"].default = "stg-web_readonly";
    });
    expect(rows(d, "変")).toEqual(["team-a - - default の変更: stg-web_readonly"]);
    expect(d.increased).toBe(false);
  });
});

describe("変更後に選べる用途", () => {
  it("すべての用途と flags の和を付ける", () => {
    const d = diff(() => {});
    const a = d.selectable.find((t) => t.team === "team-a");
    expect(a?.profiles).toContain("prod-app_athena-query");
    expect(a?.profiles).toContain("stg-web_readonly");
    expect(a?.flags).toContain("cost");
    expect(d.selectable.find((t) => t.team === "team-b")?.flags).toEqual([]);
    expect(renderDiff(d)).toMatch(/\| team-b \| stg-web_readonly \| なし \|/);
  });
});

describe("メンバーの増減", () => {
  const dirs = (after: Record<string, string[]>) => {
    const next = snapshot();
    next.access[CF_ACCOUNT] = accessSnapshot(after);
    return { before: writeSnapshot(snapshot()), after: writeSnapshot(next) };
  };

  it("前後の snapshot を渡したときだけ、人数で出す", () => {
    const d = diffTeams(
      sources(),
      sources(),
      dirs({
        "team-a": ["alice@example.com"],
        "team-b": [...(MEMBERS["team-b"] ?? []), "eve@example.com"],
      }),
    );
    expect(increases(d)).toEqual(["team-b - - メンバーの追加: 1 人"]);
    expect(decreases(d)).toEqual(["team-a - - メンバーの削除: 1 人"]);
    expect(renderDiff(d)).not.toContain("@");
  });

  it("読めなければ、判断できないので増", () => {
    const d = diffTeams(sources(), sources(), { before: "/nonexistent", after: "/nonexistent" });
    expect(increases(d)).toEqual([
      "team-a - - メンバーの増減を確かめられない",
      "team-b - - メンバーの増減を確かめられない",
    ]);
  });
});

describe("scripts/teams/diff.ts（実プロセス）", () => {
  const run = (args: string[]) =>
    spawnSync(join(root, "node_modules/.bin/tsx"), ["scripts/teams/diff.ts", ...args], {
      cwd: root,
      encoding: "utf8",
    });

  it("表を Markdown で出し、「増」があっても 0 で終わる", () => {
    const base = join(tmp(), "teams");
    cpSync(EXAMPLE_DIR, base, { recursive: true });
    const after = join(tmp(), "teams");
    cpSync(EXAMPLE_DIR, after, { recursive: true });
    const path = join(after, "accounts.json");
    const accounts = JSON.parse(readFileSync(path, "utf8"));
    accounts["stg-web"].enablePowerUser = true;
    writeFileSync(path, JSON.stringify(accounts));
    const r = run(["--base", base, "--dir", after]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("| 増 | - | stg-web | - | enablePowerUser が true になる |");
    expect(r.stdout).not.toMatch(/\d{12}|@example\.com.*alice/);
  });

  it.each([
    [[]],
    [["--base", "/nonexistent"]],
    [["--base", EXAMPLE_DIR, "--dir", "/nonexistent"]],
    [["--base", EXAMPLE_DIR, "--dir", EXAMPLE_DIR, "--snapshot", "x"]],
    [["--unknown"]],
  ])("引数や入力の誤り %j は 2 で終わる", (args) => {
    const r = run(args);
    expect(r.status, r.stdout).toBe(2);
    expect(r.stdout).toBe("");
  });
});
