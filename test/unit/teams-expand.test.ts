// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 用途の Policy の ${NAME} を文字列として扱う
import { describe, expect, it } from "vitest";
import { ExpandError, expandStatements, placeholdersOf } from "../../scripts/teams/lib/expand";

const A = "arn:aws:s3:::example-a";
const B = "arn:aws:s3:::example-b";

const stmt = (resource: unknown) => ({
  Effect: "Allow",
  Action: ["s3:GetObject"],
  Resource: resource,
});

describe("placeholdersOf", () => {
  it("入れ子の文字列から名前を集める", () => {
    const names = placeholdersOf([
      stmt(["${ARNS}", "arn:aws:s3:::${BUCKET}/*"]),
      { Condition: { StringLike: { k: "${OTHER}" } } },
    ]);
    expect([...names].sort()).toEqual(["ARNS", "BUCKET", "OTHER"]);
  });

  it.each(["${", "a${B", "${}"])("壊れた形 %s は失敗", (s) => {
    expect(() => placeholdersOf([stmt(s)])).toThrow(ExpandError);
  });

  it("鍵の中の ${} は失敗", () => {
    expect(() => placeholdersOf([{ "${X}": "y" }])).toThrow(ExpandError);
  });
});

describe("expandStatements", () => {
  it("配列の要素が ${NAME} だけなら、値を 1 つずつ要素にする", () => {
    const out = expandStatements([stmt(["${ARNS}", "arn:aws:s3:::fixed"])], {
      declared: { ARNS: "fail" },
      values: { ARNS: [A, B] },
    });
    expect(out).toEqual([stmt([A, B, "arn:aws:s3:::fixed"])]);
  });

  it("文字列の途中の ${NAME} は文字列の値を埋める", () => {
    const out = expandStatements([stmt(["arn:aws:s3:::${BUCKET}", "arn:aws:s3:::${BUCKET}/*"])], {
      declared: { BUCKET: "fail" },
      values: { BUCKET: "example-results" },
    });
    expect(out).toEqual([stmt(["arn:aws:s3:::example-results", "arn:aws:s3:::example-results/*"])]);
  });

  it.each([
    ["空の配列", ["${ARNS}"], [] as string[]],
    ["空の文字列", ["arn:aws:s3:::${ARNS}"], ""],
  ])("%s で omitStatement なら文ごと省く", (_, resource, value) => {
    const out = expandStatements([stmt("*"), stmt(resource)], {
      declared: { ARNS: "omitStatement" },
      values: { ARNS: value },
    });
    expect(out).toEqual([stmt("*")]);
  });

  it("ほかに要素があっても、空の値を使う文はまるごと省く（空の配列も残さない）", () => {
    const out = expandStatements([stmt(["${ARNS}", A])], {
      declared: { ARNS: "omitStatement" },
      values: { ARNS: [] },
    });
    expect(out).toEqual([]);
  });

  it("空で fail なら失敗", () => {
    expect(() =>
      expandStatements([stmt(["${ARNS}", A])], {
        declared: { ARNS: "fail" },
        values: { ARNS: [] },
      }),
    ).toThrow(/ARNS/);
  });

  it("値が無ければ失敗（omitStatement でも）", () => {
    expect(() =>
      expandStatements([stmt(["${ARNS}"])], { declared: { ARNS: "omitStatement" }, values: {} }),
    ).toThrow(/ARNS/);
  });

  it("宣言に無い名前は失敗", () => {
    expect(() => expandStatements([stmt("${aws:username}")], { declared: {}, values: {} })).toThrow(
      ExpandError,
    );
  });

  it.each([
    ["配列の要素の位置に文字列の値", ["${V}"], "arn:aws:s3:::x"],
    ["文字列の途中に配列の値", ["arn:aws:s3:::${V}"], ["x"]],
    ["配列の外の位置に配列の値", "${V}", [A]],
    ["配列の値が ARN でない（*）", ["${V}"], ["*"]],
    ["配列の値に空の要素", ["${V}"], [""]],
    ["配列の値に ${}", ["${V}"], ["arn:aws:s3:::${X}"]],
    ["文字列の値に *", ["arn:aws:s3:::${V}"], "*"],
    ["文字列の値に ?", ["arn:aws:s3:::${V}"], "a?"],
    ["文字列の値に $", ["arn:aws:s3:::${V}"], "${X}"],
    ["文字列の値に空白", ["arn:aws:s3:::${V}"], "a b"],
    ["値が文字列でも配列でもない", ["${V}"], 1],
  ])("%s は失敗し、値を文面に出さない", (_, resource, value) => {
    let thrown: unknown;
    try {
      expandStatements([stmt(resource)], {
        declared: { V: "fail" },
        values: { V: value as never },
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ExpandError);
    expect((thrown as Error).message).not.toContain("arn:");
  });

  it("入力を書き換えない", () => {
    const input = [stmt(["${ARNS}"])];
    const copy = structuredClone(input);
    expandStatements(input, { declared: { ARNS: "fail" }, values: { ARNS: [A] } });
    expect(input).toEqual(copy);
  });
});
