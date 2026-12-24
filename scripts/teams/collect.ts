// mise run teams:collect の入口。チーム方式の実状態を読み取りだけで集めて、.teams-snapshot/ に保存する。
//   --aws     AWS CLI で IAM と CloudFormation を読む（アカウントごとに --profile <別名>=<プロファイル>）
//   --access  Cloudflare の API で Access のアプリとポリシーを読む（CLOUDFLARE_API_TOKEN）
//   --worker  Cloudflare の API で配置済みの Worker を読む（同上）
// 保存するのは、検査が読む項目だけ（lib/snapshot-fields.ts）。保存物には email とアカウント ID が入るので、所有者だけが読める権限にする。出力には件数だけを出す。
// 終了コード: 0 = すべて読めた、2 = 引数の誤り・設定が読めない・1 つでも読めなかった。
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { NAME_RE, REGION_RE, record, safeKey, text } from "../../src/teams/config";
import { SNAPSHOT_MARKER, SNAPSHOT_VERSION, type SnapshotKind } from "./lib/aws-checks";
import { trimAccess, trimAws, trimWorker } from "./lib/snapshot-fields";
import { relayValues } from "./lib/static-checks";

/** 呼んでよい AWS CLI のコマンド。読み取りだけ。 */
export const AWS_READ_COMMANDS = [
  ["iam", "get-account-authorization-details"],
  ["iam", "list-open-id-connect-providers"],
  ["iam", "get-open-id-connect-provider"],
  ["iam", "get-role"],
  ["cloudformation", "describe-stacks"],
] as const;

/** 呼んでよい Cloudflare の API のパス。GET だけ。 */
export const CLOUDFLARE_READ_PATHS = [
  "accounts/{account}/access/apps",
  "accounts/{account}/access/policies/{policy}",
  "accounts/{account}/workers/workers/{script}",
  "accounts/{account}/workers/scripts/{script}/deployments",
  "accounts/{account}/workers/scripts/{script}/versions/{version}",
] as const;

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4/";
const API_TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 1000;
const PROFILE_RE = /^[A-Za-z0-9_.@+][A-Za-z0-9_.@+-]{0,127}$/;
const CF_ACCOUNT_RE = /^[0-9a-f]{32}$/;

// biome-ignore lint/suspicious/noExplicitAny: 外から来る応答の形は、検査の側で確かめる
type Json = any;

export interface CollectOptions {
  dir: string;
  out: string;
  targets: { aws: boolean; access: boolean; worker: boolean };
  /** 別名 → AWS CLI のプロファイル */
  profiles: Record<string, string>;
  /** CloudFormation を読むリージョン。空なら CLI の設定のリージョン */
  regions: string[];
  workerName?: string;
  wranglerConfig: string;
  wranglerEnv: string;
}

export interface CollectDeps {
  /** `aws` を引数の列で呼び、標準出力を返す。失敗は例外。 */
  aws: (args: string[]) => string;
  fetch: typeof fetch;
  env: Record<string, string | undefined>;
  log: (line: string) => void;
}

/** 読み取りの失敗。文面は、何を読もうとしたかだけ。 */
class ReadFailure extends Error {}

// ---- 保存 ----

function writeAll(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

const ownerOnly = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
};

/** 保存先を作り、前の収集が作ったファイルだけを消す（古い結果で合格にしない）。 */
function prepare(out: string, kind: SnapshotKind): void {
  ownerOnly(out);
  const dir = join(out, kind);
  ownerOnly(dir);
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      if (JSON.parse(readFileSync(path, "utf8")).snapshot !== SNAPSHOT_MARKER) continue;
    } catch {
      continue;
    }
    rmSync(path);
  }
}

function save(out: string, kind: SnapshotKind, name: string, body: Record<string, unknown>): void {
  writeAll(join(out, kind, `${name}.json`), {
    snapshot: SNAPSHOT_MARKER,
    kind,
    formatVersion: SNAPSHOT_VERSION,
    collectedAt: new Date().toISOString(),
    ...body,
  });
}

// ---- 設定 ----

interface Settings {
  accounts: { alias: string; accountId: string }[];
  rolePath: string;
  cloudflareAccountId: string;
  teams: { accountId: string; policyId: string }[];
}

function readJson(dir: string, name: string): unknown {
  try {
    return JSON.parse(readFileSync(join(dir, name), "utf8"));
  } catch {
    // Node の文面には中身の一部が入るので出さない
    throw new Error(`${name} を読めないか、JSON ではない`);
  }
}

/** 収集に使う値だけを読む。ファイル名や URL に入る値は、形を確かめる。 */
function settingsOf(dir: string): Settings {
  const relay = relayValues(readJson(dir, "relay.json"));
  const accounts = Object.entries(record(readJson(dir, "accounts.json"), "accounts")).map(
    ([alias, value]) => ({
      alias: text(alias, "accounts の別名", NAME_RE),
      accountId: text(record(value, "accounts").accountId, "accountId", /^\d{12}$/),
    }),
  );
  const teams = record(record(readJson(dir, "teams.json"), "teams.json").teams, "teams");
  return {
    accounts,
    rolePath: relay.path,
    cloudflareAccountId: text(relay.cloudflareAccountId, "cloudflareAccountId", CF_ACCOUNT_RE),
    teams: Object.values(teams).map((team) => {
      const access = record(record(team, "teams").access, "teams.access");
      return {
        accountId: text(access.accountId, "access.accountId", CF_ACCOUNT_RE),
        policyId: text(access.policyId, "access.policyId"),
      };
    }),
  };
}

function workerNameOf(options: CollectOptions): string {
  if (options.workerName !== undefined) return options.workerName;
  const parsed = ts.parseConfigFileTextToJson(
    "wrangler.jsonc",
    readFileSync(options.wranglerConfig, "utf8"),
  );
  if (parsed.error) throw new Error("wrangler の設定が JSONC ではない");
  const config = record(parsed.config, "wrangler");
  const environments = config.env === undefined ? {} : record(config.env, "wrangler.env");
  const env = options.wranglerEnv;
  if (env === "" || Object.keys(environments).length === 0)
    return text(config.name, "wrangler.name");
  const target = record(environments[env], "wrangler の環境");
  // 名前つきの環境で name を省くと、wrangler は <name>-<環境> を使う
  return target.name === undefined
    ? `${text(config.name, "wrangler.name")}-${env}`
    : text(target.name, "wrangler の環境の name");
}

function checkOptions(options: CollectOptions, settings: Settings): void {
  if (!options.targets.aws) return;
  const aliases = settings.accounts.map((a) => a.alias);
  for (const [alias, profile] of Object.entries(options.profiles)) {
    if (!aliases.includes(alias))
      throw new Error(`accounts.json に無い別名のプロファイル: ${safeKey(alias)}`);
    if (!PROFILE_RE.test(profile)) throw new Error("プロファイル名の形が不正");
  }
  if (aliases.length > 1 && aliases.some((a) => options.profiles[a] === undefined))
    throw new Error("アカウントが複数あるときは、すべての別名に --profile を指定する");
  if (!options.regions.every((r) => REGION_RE.test(r))) throw new Error("リージョンの形が不正");
}

// ---- AWS ----

function awsAccount(
  options: CollectOptions,
  settings: Settings,
  account: Settings["accounts"][number],
  deps: CollectDeps,
): { body: Record<string, unknown>; summary: string } {
  const profile = options.profiles[account.alias];
  const call = (command: (typeof AWS_READ_COMMANDS)[number], extra: string[] = []): Json => {
    const name = command.join(" ");
    try {
      return JSON.parse(
        deps.aws([
          ...command,
          ...extra,
          "--output",
          "json",
          "--no-cli-pager",
          ...(profile === undefined ? [] : ["--profile", profile]),
        ]),
      );
    } catch {
      throw new ReadFailure(name);
    }
  };
  const [details, listProviders, getProvider, getRole, describeStacks] = AWS_READ_COMMANDS;

  // 未確認: 読み取りだけの権限で、ロール・プロバイダー・スタックを全部読めることに頼っている
  const authorizationDetails = call(details, ["--filter", "Role"]);
  const roles: Json[] = authorizationDetails?.RoleDetailList;
  const own = `arn:aws:iam::${account.accountId}:role/`;
  if (!Array.isArray(roles) || !roles.every((r) => String(r?.Arn).startsWith(own)))
    throw new ReadFailure(details.join(" "));

  const providerList = call(listProviders);
  const entries: Json[] = providerList?.OpenIDConnectProviderList;
  if (!Array.isArray(entries)) throw new ReadFailure(listProviders.join(" "));
  const providers = Object.fromEntries(
    entries.map((p) => [
      String(p?.Arn),
      call(getProvider, ["--open-id-connect-provider-arn", String(p?.Arn)]),
    ]),
  );

  const roleDetails = Object.fromEntries(
    roles
      .filter((r) => r.Path === `/${settings.rolePath}/`)
      .map((r) => [String(r.RoleName), call(getRole, ["--role-name", String(r.RoleName)])]),
  );

  const regions = options.regions.length > 0 ? options.regions : ["default"];
  const stacks = Object.fromEntries(
    regions.map((region) => [
      region,
      call(describeStacks, options.regions.length > 0 ? ["--region", region] : []),
    ]),
  );

  return {
    body: trimAws({ authorizationDetails, providerList, providers, roleDetails, stacks }),
    summary: `roles=${roles.length} providers=${entries.length}`,
  };
}

// ---- Cloudflare ----

/** 一覧のパス（{…} は ids の値に置き換える）への GET。 */
async function get(
  deps: CollectDeps,
  token: string,
  path: (typeof CLOUDFLARE_READ_PATHS)[number],
  ids: Record<string, string>,
  query = "",
): Promise<Json> {
  const filled = path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = ids[name];
    if (!value || value === "." || value === "..") throw new ReadFailure(path);
    return encodeURIComponent(value);
  });
  try {
    const response = await deps.fetch(`${CLOUDFLARE_API}${filled}${query}`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      // トークンが転送先に渡らないようにする
      redirect: "manual",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (response.status !== 200) throw new ReadFailure(path);
    const body = (await response.json()) as Json;
    if (body?.success !== true || body.result === undefined || body.result === null)
      throw new ReadFailure(path);
    return body;
  } catch {
    throw new ReadFailure(path);
  }
}

/** ページを最後まで読む。件数が合わなければ失敗にする。 */
async function allPages(
  deps: CollectDeps,
  token: string,
  path: (typeof CLOUDFLARE_READ_PATHS)[number],
  ids: Record<string, string>,
): Promise<Json[]> {
  const all: Json[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await get(deps, token, path, ids, `?page=${page}&per_page=${PAGE_SIZE}`);
    const info = body.result_info;
    const total = info?.total_count;
    const pages = info?.total_pages ?? Math.ceil(total / info?.per_page);
    if (!Array.isArray(body.result) || info?.page !== page || !Number.isInteger(pages))
      throw new ReadFailure(path);
    all.push(...body.result);
    if (page < pages) continue;
    if (total !== undefined && total !== all.length) throw new ReadFailure(path);
    return all;
  }
  throw new ReadFailure(path);
}

async function accessAccount(
  settings: Settings,
  accountId: string,
  token: string,
  deps: CollectDeps,
): Promise<{ body: Record<string, unknown>; summary: string }> {
  const [appsPath, policyPath] = CLOUDFLARE_READ_PATHS;
  const apps = await allPages(deps, token, appsPath, { account: accountId });
  const policies: Record<string, unknown> = {};
  for (const team of settings.teams.filter((t) => t.accountId === accountId))
    policies[team.policyId] = (
      await get(deps, token, policyPath, { account: accountId, policy: team.policyId })
    ).result;
  return {
    body: trimAccess({ accountId, apps, policies }),
    summary: `apps=${apps.length} policies=${Object.keys(policies).length}`,
  };
}

async function worker(
  accountId: string,
  script: string,
  token: string,
  deps: CollectDeps,
): Promise<{ body: Record<string, unknown>; summary: string }> {
  const [, , workerPath, deploymentsPath, versionPath] = CLOUDFLARE_READ_PATHS;
  const ids = { account: accountId, script };
  const found = (await get(deps, token, workerPath, ids)).result;
  const deployments = (await get(deps, token, deploymentsPath, ids)).result;
  // 先頭が今の配置
  const active: Json[] = deployments?.deployments?.[0]?.versions;
  if (!Array.isArray(active) || active.length === 0) throw new ReadFailure(deploymentsPath);
  const versions: Record<string, unknown> = {};
  for (const v of active)
    versions[String(v?.version_id)] = (
      await get(deps, token, versionPath, { ...ids, version: String(v?.version_id ?? "") })
    ).result;
  return {
    body: trimWorker({ accountId, scriptName: script, worker: found, deployments, versions }),
    summary: `versions=${active.length}`,
  };
}

// ---- 全体 ----

/**
 * 実状態を集めて保存する。読めなかった項目は、失敗の記録だけを保存して failures に入れる。
 * 引数や設定の誤りは、何も呼ばずに例外にする。
 */
export async function collect(
  options: CollectOptions,
  deps: CollectDeps,
): Promise<{ failures: string[] }> {
  const settings = settingsOf(options.dir);
  checkOptions(options, settings);
  const script = options.targets.worker ? workerNameOf(options) : "";
  const failures: string[] = [];

  /** 1 つの単位を読んで保存する。失敗したら、その単位は失敗の記録だけにする。 */
  const unit = async (
    kind: SnapshotKind,
    name: string,
    label: string,
    read: () => Promise<{ body: Record<string, unknown>; summary: string }>,
  ) => {
    try {
      const { body, summary } = await read();
      save(options.out, kind, name, body);
      deps.log(`${label} ${summary}`);
    } catch (e) {
      if (!(e instanceof ReadFailure)) throw e;
      save(options.out, kind, name, { errors: [e.message] });
      failures.push(`${label} ${e.message}`);
      deps.log(`${label}: ${e.message} を読めない`);
    }
  };

  if (options.targets.aws) {
    prepare(options.out, "aws");
    for (const account of settings.accounts)
      await unit("aws", account.alias, `aws account=${account.alias}`, async () =>
        awsAccount(options, settings, account, deps),
      );
  }

  if (!options.targets.access && !options.targets.worker) return { failures };
  if (options.targets.access) prepare(options.out, "access");
  if (options.targets.worker) prepare(options.out, "worker");
  const token = deps.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    deps.log("CLOUDFLARE_API_TOKEN が無いので、Cloudflare は読まない");
    failures.push("cloudflare CLOUDFLARE_API_TOKEN");
    return { failures };
  }
  if (options.targets.access)
    // アカウント ID は出力に出さない
    for (const accountId of new Set(settings.teams.map((t) => t.accountId)))
      await unit("access", accountId, "access", () =>
        accessAccount(settings, accountId, token, deps),
      );
  if (options.targets.worker)
    await unit("worker", "worker", "worker", () =>
      worker(settings.cloudflareAccountId, script, token, deps),
    );
  return { failures };
}

// ---- CLI ----

const USAGE =
  "使い方: collect.ts --aws|--access|--worker [--dir <設定>] [--out <保存先>] [--profile <別名>=<プロファイル>]... [--region <リージョン>]... [--worker-name <名前>]";

function cliOptions(): CollectOptions {
  const { values } = parseArgs({
    options: {
      aws: { type: "boolean" },
      access: { type: "boolean" },
      worker: { type: "boolean" },
      dir: { type: "string" },
      out: { type: "string" },
      profile: { type: "string", multiple: true },
      region: { type: "string", multiple: true },
      "worker-name": { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const targets = {
    aws: values.aws === true,
    access: values.access === true,
    worker: values.worker === true,
  };
  if (!targets.aws && !targets.access && !targets.worker) throw new Error("対象が無い");
  const profiles = Object.fromEntries(
    (values.profile ?? []).map((p) => {
      const match = /^([^=]+)=(.+)$/.exec(p);
      if (!match) throw new Error("--profile は <別名>=<プロファイル>");
      return [match[1] as string, match[2] as string];
    }),
  );
  return {
    dir: resolve(values.dir ?? "config/teams"),
    out: resolve(values.out ?? ".teams-snapshot"),
    targets,
    profiles,
    regions: values.region ?? [],
    ...(values["worker-name"] === undefined ? {} : { workerName: values["worker-name"] }),
    wranglerConfig: resolve(process.env.AWSBRIDGE_WRANGLER_CONFIG || "wrangler.team.jsonc"),
    wranglerEnv: process.env.AWSBRIDGE_WRANGLER_ENV ?? "dev",
  };
}

/** aws の出力と失敗の文面は、呼んだ側にも出さない。 */
function runAws(args: string[]): string {
  const result = spawnSync("aws", args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, AWS_PAGER: "" },
  });
  if (result.status !== 0) throw new Error("aws が失敗した");
  return result.stdout;
}

async function main(): Promise<number> {
  let options: CollectOptions;
  try {
    options = cliOptions();
  } catch {
    console.error(USAGE);
    return 2;
  }
  const { failures } = await collect(options, {
    aws: runAws,
    fetch,
    env: process.env,
    log: (line) => console.error(`teams:collect: ${line}`),
  });
  console.error(`teams:collect: 失敗 ${failures.length} 件`);
  return failures.length > 0 ? 2 : 0;
}

if (resolve(process.argv[1] ?? "") === import.meta.filename) {
  try {
    process.exitCode = await main();
  } catch (e) {
    // 設定の誤りの文面は値を含まない。ほかの失敗は、種類だけを出す
    const known = e instanceof Error && ["Error", "TeamsConfigError"].includes(e.name);
    const detail = known && !("code" in (e as object)) ? (e as Error).message : (e as Error).name;
    console.error(`teams:collect 失敗: ${detail}`);
    process.exitCode = 2;
  }
}
