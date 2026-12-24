// mise run teams:check の入口。ファイルを読んで静的な検査（S）を行う。--snapshot を渡すと実状態（A・C・W）も見る。外に出ない。
// 出力は 1 行 1 件（--json は配列）。終了コード: 0 = FAIL なし、1 = FAIL あり、2 = 引数の誤り・入力が無いか読めない・途中で失敗。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { safeKey, TeamsConfigError } from "../../src/teams/config";
import { checkAccess } from "./lib/access-checks";
import { checkAws } from "./lib/aws-checks";
import type { TeamsSources } from "./lib/build";
import {
  type Finding,
  formatFinding,
  parseWranglerConfig,
  runStaticChecks,
  type SnapshotCheckInput,
  type StaticInput,
} from "./lib/static-checks";
import { checkWorker } from "./lib/worker-checks";

const DEFAULT_DIR = "config/teams";
const DEFAULT_WRANGLER_CONFIG = "wrangler.team.jsonc";
const DEFAULT_TEMPLATE = resolve(import.meta.dirname, "../../infra/aws/awsbridge-team.yaml");
const PARAMS_DIR = "params";

function usage(): never {
  console.error(
    "使い方: check.ts [--dir <設定>] [--wrangler <設定ファイル>] [--template <テンプレート>] [--params <パラメーターのディレクトリ>] [--snapshot <ディレクトリ>] [--json]",
  );
  process.exit(2);
}

function options() {
  try {
    return parseArgs({
      options: {
        dir: { type: "string" },
        wrangler: { type: "string" },
        template: { type: "string" },
        params: { type: "string" },
        snapshot: { type: "string" },
        json: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch {
    return usage();
  }
}

/** 読めなければ undefined。失敗の扱いは検査の側で決める。 */
function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** ディレクトリの *.json を、拡張子を除いた名前を鍵にして読む。一覧が取れなければ undefined。 */
function readJsonFiles(dir: string): Record<string, string | undefined> | undefined {
  try {
    return Object.fromEntries(
      readdirSync(dir)
        .filter((f) => f.endsWith(".json") && !f.startsWith("."))
        .sort()
        .map((f) => [f.slice(0, -".json".length), read(join(dir, f))]),
    );
  } catch {
    return undefined;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** 検査に渡す前の、入力の集め方の失敗。 */
const problems: Finding[] = [];
const problem = (id: string, reason: string) => problems.push({ level: "FAIL", id, reason });

/** 読めた設定。1 つでも読めなければ undefined（理由は静的な検査が出す）。 */
function parsedSources(input: StaticInput): TeamsSources | undefined {
  try {
    const parse = (source: string | undefined) => JSON.parse(source as string) as unknown;
    return {
      teams: parse(input.teams),
      accounts: parse(input.accounts),
      relay: parse(input.relay),
      profiles: Object.fromEntries(
        Object.entries(input.profiles).map(([name, source]) => [name, parse(source)]),
      ),
    };
  } catch {
    return undefined;
  }
}

function main(): number {
  const args = options();
  const dir = resolve(args.dir ?? DEFAULT_DIR);

  // 配置（scripts/wrangler.sh）と同じ設定と環境を見る
  const wranglerPath = resolve(
    args.wrangler ?? (process.env.AWSBRIDGE_WRANGLER_CONFIG || DEFAULT_WRANGLER_CONFIG),
  );
  let wrangler: StaticInput["wrangler"];
  let generatedPath: string | undefined;
  try {
    const config = parseWranglerConfig(
      readFileSync(wranglerPath, "utf8"),
      process.env.AWSBRIDGE_WRANGLER_ENV ?? "dev",
    );
    wrangler = { oidcTokens: config.oidcTokens };
    // 検査するのは、配置で取り込まれる生成物そのもの
    const alias = config.teamsAlias;
    if (typeof alias === "string" && (isAbsolute(alias) || alias.startsWith(".")))
      generatedPath = resolve(dirname(wranglerPath), alias);
    else problem("S2", "wrangler の設定に awsbridge:teams の alias（ファイルのパス）が無い");
  } catch (e) {
    wrangler = undefined;
    // 設定の誤りの文面は値を含まない。JSON の読み取りの失敗は、静的な検査が「読めない」と出す
    if (e instanceof TeamsConfigError) problem("S8", e.message);
  }

  // 用途の定義のディレクトリは、ビルドと同じく無くてもよい
  const profilesDir = join(dir, "profiles");
  const profiles = exists(profilesDir) ? readJsonFiles(profilesDir) : {};

  const paramsDir = args.params ? resolve(args.params) : join(dir, PARAMS_DIR);
  let params: StaticInput["params"];
  if (args.params !== undefined || exists(paramsDir)) {
    const files = readJsonFiles(paramsDir);
    if (!files) problem("S7", "パラメーターのディレクトリを読めない");
    params = files ?? {};
  }

  const input: StaticInput = {
    teams: read(join(dir, "teams.json")),
    accounts: read(join(dir, "accounts.json")),
    relay: read(join(dir, "relay.json")),
    profiles: profiles ?? { profiles: undefined },
    generated: generatedPath === undefined ? undefined : read(generatedPath),
    template: read(args.template ? resolve(args.template) : DEFAULT_TEMPLATE),
    wrangler,
    ...(params === undefined ? {} : { params }),
  };
  const result = runStaticChecks(input);

  const snapshotFindings: Finding[] = [];
  let snapshotMissing = false;
  if (args.snapshot !== undefined) {
    const snapshot: SnapshotCheckInput = {
      snapshotDir: resolve(args.snapshot),
      sources: parsedSources(input),
      ...(params === undefined ? {} : { params }),
    };
    if (!isDirectory(snapshot.snapshotDir)) {
      snapshotMissing = true;
      console.error("teams:check: snapshot のディレクトリを読めない");
    }
    snapshotFindings.push(
      ...checkAws(snapshot),
      ...checkAccess(snapshot),
      ...checkWorker(snapshot),
    );
  }

  const findings = [...problems, ...result.findings, ...snapshotFindings];
  if (args.json) console.log(JSON.stringify(findings, null, 2));
  else for (const f of findings) console.log(formatFinding(f));
  const count = (level: Finding["level"]) => findings.filter((f) => f.level === level).length;
  console.error(`teams:check: FAIL ${count("FAIL")}、WARN ${count("WARN")}、INFO ${count("INFO")}`);

  if (result.unreadable || problems.length > 0 || snapshotMissing) return 2;
  return count("FAIL") > 0 ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (e) {
  // 想定外の失敗の文面には値が入りうるので、種類だけを出す
  console.error(`teams:check 失敗: ${safeKey((e as Error).name)}`);
  process.exitCode = 2;
}
