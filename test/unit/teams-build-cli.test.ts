import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url).pathname;
const EXAMPLE = join(root, "config/teams.example");

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});
const workdir = () => {
  const dir = mkdtempSync(join(tmpdir(), "awsbridge-teams-build-"));
  tmpDirs.push(dir);
  const config = join(dir, "teams");
  cpSync(EXAMPLE, config, { recursive: true });
  return { dir, config, out: join(dir, "teams.generated.json") };
};

const run = (...args: string[]) =>
  spawnSync(join(root, "node_modules/.bin/tsx"), ["scripts/teams/build.ts", ...args], {
    cwd: root,
    encoding: "utf8",
  });

describe("scripts/teams/build.ts", () => {
  it("例の設定から、追跡している例と同じ生成物を書いて 0 で終わる", () => {
    const { config, out } = workdir();
    const r = run("--dir", config, "--out", out);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    expect(readFileSync(out, "utf8")).toBe(
      readFileSync(join(root, "config/teams.example.generated.json"), "utf8"),
    );
  });

  it("警告は stderr に出して 0 で終わる", () => {
    const { config, out } = workdir();
    const file = join(config, "profiles/debug-operations.json");
    const profile = JSON.parse(readFileSync(file, "utf8"));
    profile.policy.Statement[0].Action.push(`ecs:${"A".repeat(120)}`);
    writeFileSync(file, JSON.stringify(profile));
    const r = run("--dir", config, "--out", out);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("警告");
    expect(existsSync(out)).toBe(true);
  });

  it("設定が無ければ 0 以外で終わり、古い生成物を残さない", () => {
    const { dir, out } = workdir();
    writeFileSync(out, "old");
    const r = run("--dir", join(dir, "nothing"), "--out", out);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("teams.json");
    expect(r.stdout).toBe("");
    expect(existsSync(out)).toBe(false);
  });

  it("設定が不正なら 0 以外で終わり、古い生成物を残さず、値を出さない", () => {
    const { config, out } = workdir();
    expect(run("--dir", config, "--out", out).status).toBe(0);
    const file = join(config, "accounts.json");
    const accounts = JSON.parse(readFileSync(file, "utf8"));
    accounts["prod-app"].accountRole = "management";
    writeFileSync(file, JSON.stringify(accounts));
    const r = run("--dir", config, "--out", out);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("enablePowerUser");
    expect(r.stderr).not.toMatch(/arn:|\d{12}|@/);
    expect(existsSync(out)).toBe(false);
  });

  it.each([["--unknown"], ["extra"], ["--out"]])("引数の誤り %s は 2 で終わる", (arg) => {
    const r = run(arg);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
  });

  it("書き出し先が .generated.json でなければ、何も消さずに 2 で終わる", () => {
    const { config } = workdir();
    const target = join(config, "teams.json");
    const r = run("--dir", config, "--out", target);
    expect(r.status).toBe(2);
    expect(existsSync(target)).toBe(true);
  });
});
