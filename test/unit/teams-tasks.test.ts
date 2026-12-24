import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url).pathname;
const toml = readFileSync(join(root, "mise.toml"), "utf8");

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

describe("引数の無い teams の CLI", () => {
  it.each(["diff", "collect"])("scripts/teams/%s.ts は使い方を出して終了コード 2", (name) => {
    const r = spawnSync(join(root, "node_modules/.bin/tsx"), [`scripts/teams/${name}.ts`], {
      cwd: root,
      encoding: "utf8",
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("使い方");
    expect(r.stdout).toBe("");
  });
});

describe("scripts/teams/check.ts", () => {
  it("設定が無ければ FAIL を出して終了コード 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "awsbridge-teams-check-"));
    tmpDirs.push(dir);
    const r = spawnSync(
      join(root, "node_modules/.bin/tsx"),
      ["scripts/teams/check.ts", "--dir", join(dir, "teams")],
      { cwd: root, encoding: "utf8" },
    );
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/^FAIL S1: teams\.json を読めない$/m);
  });
});

describe("scripts/teams/build.ts", () => {
  it("設定が無ければ 0 以外で終わり、生成物を書かない", () => {
    const dir = mkdtempSync(join(tmpdir(), "awsbridge-teams-build-"));
    tmpDirs.push(dir);
    const out = join(dir, "teams.generated.json");
    const r = spawnSync(
      join(root, "node_modules/.bin/tsx"),
      ["scripts/teams/build.ts", "--dir", join(dir, "teams"), "--out", out],
      { cwd: root, encoding: "utf8" },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("teams:build 失敗");
    expect(r.stdout).toBe("");
    expect(() => readFileSync(out)).toThrow();
  });
});

describe("mise.toml の teams のタスク", () => {
  it.each(["build", "deploy", "check", "diff", "collect", "secret"])("teams:%s がある", (name) => {
    expect(toml).toContain(`[tasks."teams:${name}"]`);
  });
});

// mise.toml の teams:deploy を、偽の pnpm と偽の scripts/wrangler.sh を置いた一時ディレクトリで実行する。
// 本物のビルド・検査・配置コマンドは動かない
function deploy(exit: { build: number; check: number }) {
  const dir = mkdtempSync(join(tmpdir(), "awsbridge-teams-deploy-"));
  tmpDirs.push(dir);
  const log = join(dir, "log.txt");
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "mise.toml"), toml.replace(/^\[tools\][\s\S]*?(?=^\[env\])/m, ""));
  writeFileSync(
    join(dir, "bin/pnpm"),
    `#!/bin/sh\necho "pnpm $*" >> "${log}"\ncase "$*" in\n  *scripts/teams/build.ts*) exit ${exit.build} ;;\n  *scripts/teams/check.ts*) exit ${exit.check} ;;\nesac\nexit 0\n`,
  );
  chmodSync(join(dir, "bin/pnpm"), 0o755);
  writeFileSync(
    join(dir, "scripts/wrangler.sh"),
    `#!/bin/sh\necho "wrangler config=$AWSBRIDGE_WRANGLER_CONFIG $*" >> "${log}"\n`,
  );
  const r = spawnSync("mise", ["run", "teams:deploy"], {
    cwd: dir,
    encoding: "utf8",
    // 親の環境（手元の値）を持ち込まない。利用者のグローバルな mise 設定も読まない
    env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      MISE_TRUSTED_CONFIG_PATHS: dir,
      AWSBRIDGE_ISSUER: "https://awsbridge.example.com",
    },
  });
  let lines: string[] = [];
  try {
    lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  } catch {
    // 何も呼ばれていない
  }
  return { ...r, lines };
}

describe("mise run teams:deploy", () => {
  it("ビルド → 静的な検査 → 配置の順で、チーム用の設定を使う", () => {
    const r = deploy({ build: 0, check: 0 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.lines).toEqual([
      "pnpm tsx scripts/teams/build.ts",
      "pnpm tsx scripts/teams/check.ts",
      "wrangler config=wrangler.team.jsonc deploy --var ISSUER:https://awsbridge.example.com",
    ]);
  });
  it.each([1, 2])("静的な検査が終了コード %i で失敗したら配らない", (code) => {
    const r = deploy({ build: 0, check: code });
    expect(r.status).not.toBe(0);
    expect(r.lines).toEqual(["pnpm tsx scripts/teams/build.ts", "pnpm tsx scripts/teams/check.ts"]);
  });
  it("ビルドが失敗したら検査も配置もしない", () => {
    const r = deploy({ build: 1, check: 0 });
    expect(r.status).not.toBe(0);
    expect(r.lines).toEqual(["pnpm tsx scripts/teams/build.ts"]);
  });
});
