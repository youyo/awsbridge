// 試験用の wrangler の設定を作り、`wrangler dev` を起動する。
// 設定は見本（wrangler.team.jsonc）から互換フラグ・DO・migrations を読むので、見本が欠けると E2E が落ちる。
// port はすべて自動で割り当て、保存先は一時ディレクトリにする（同時に走るほかの E2E とぶつからない）。
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { experimental_readRawConfig } from "wrangler";

export const ROOT = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
const ENTRY = join(ROOT, "test/e2e/fixtures/team-entry.ts");

interface Sample {
  compatibility_date: string;
  compatibility_flags: string[];
  migrations: unknown[];
  durable_objects: unknown;
  oidc_tokens: { binding: string; audience: string }[];
}

export function sampleConfig(): Sample {
  const { rawConfig } = experimental_readRawConfig({
    config: join(ROOT, "wrangler.team.jsonc"),
  });
  return rawConfig as unknown as Sample;
}

export interface Worker {
  base: string;
  logs(): string;
  stop(): Promise<void>;
}

export interface TeamWorkerOptions {
  /** この Worker だけが使う一時ディレクトリ */
  dir: string;
  name: string;
  bundlePath: string;
  profiles: unknown;
  vars: Record<string, string>;
}

/** 試験用の wrangler の設定を書く。 */
function writeConfig(o: TeamWorkerOptions) {
  const sample = sampleConfig();
  const name = `${o.name}-${process.pid}`;
  const profilesPath = join(o.dir, "profiles.json");
  writeFileSync(profilesPath, JSON.stringify(o.profiles));
  const config = join(o.dir, "wrangler.e2e.jsonc");
  writeFileSync(
    config,
    JSON.stringify({
      name,
      main: ENTRY,
      compatibility_date: sample.compatibility_date,
      compatibility_flags: sample.compatibility_flags,
      alias: { "awsbridge:profiles": profilesPath, "awsbridge:teams": o.bundlePath },
      migrations: sample.migrations,
      durable_objects: sample.durable_objects,
      // wrangler dev の getToken() は必ず失敗するので、同じ名前の service binding にする
      services: sample.oidc_tokens.map((t) => ({
        binding: t.binding,
        service: name,
        entrypoint: "FakeOidc",
        props: { audience: t.audience },
      })),
    }),
  );
  return { sample, name, config };
}

/** 外へ通信しない（利用状況の送信・更新の確認・request.cf の取得を止める） */
const OFFLINE_ENV = {
  WRANGLER_SEND_METRICS: "false",
  WRANGLER_SEND_ERROR_REPORTS: "false",
  WRANGLER_HIDE_BANNER: "true",
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  NO_COLOR: "1",
  FORCE_COLOR: "0",
};

export async function startTeamWorker(o: TeamWorkerOptions): Promise<Worker> {
  const { config } = writeConfig(o);
  const varsFile = join(o.dir, "dev.vars");
  writeFileSync(
    varsFile,
    Object.entries(o.vars)
      .map(([k, v]) => `${k}='${v}'\n`)
      .join(""),
  );

  const proc = spawn(
    "pnpm",
    [
      "wrangler",
      "dev",
      "--config",
      config,
      "--ip",
      "127.0.0.1",
      "--port",
      "0",
      "--inspector-port",
      "0",
      "--persist-to",
      join(o.dir, "state"),
      "--env-file",
      varsFile,
    ],
    {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      env: {
        ...process.env,
        ...OFFLINE_ENV,
        WRANGLER_REGISTRY_PATH: join(o.dir, "registry"),
        MINIFLARE_REGISTRY_PATH: join(o.dir, "registry"),
      },
    },
  );
  let logs = "";
  const collect = (d: unknown) => {
    logs += String(d);
  };
  proc.stdout?.on("data", collect);
  proc.stderr?.on("data", collect);

  const base = await ready(proc, () => logs);
  return { base, logs: () => logs, stop: () => stop(proc) };
}

interface MiniflareModule {
  Miniflare: new (options: unknown) => { ready: Promise<URL>; dispose(): Promise<void> };
  convertV4MiniflareOptions(options: unknown): unknown;
}

/**
 * 同じ入口の束を、`wrangler dev` の前段の中継を挟まずに workerd で起動する。
 * 前段はクライアントの切断を Worker に伝えないので、切断の試験はこちらで行う。
 */
export async function startDirectTeamWorker(
  o: TeamWorkerOptions,
): Promise<Pick<Worker, "base" | "stop">> {
  const { sample, name, config } = writeConfig(o);
  const outdir = join(o.dir, "bundle");
  const built = spawnSync(
    "pnpm",
    ["wrangler", "deploy", "--dry-run", "--config", config, "--outdir", outdir],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...OFFLINE_ENV } },
  );
  if (built.status !== 0) throw new Error(`wrangler dry-run failed\n${built.stderr}`);

  // miniflare は wrangler が持つものを使う
  const fromWrangler = createRequire(createRequire(import.meta.url).resolve("wrangler"));
  const { Miniflare, convertV4MiniflareOptions } = fromWrangler("miniflare") as MiniflareModule;
  const { bindings } = sample.durable_objects as {
    bindings: { name: string; class_name: string }[];
  };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name,
      modules: true,
      // Request.cf の情報を外から取りに行かせない
      cf: false,
      modulesRoot: outdir,
      scriptPath: join(outdir, "team-entry.js"),
      compatibilityDate: sample.compatibility_date,
      compatibilityFlags: sample.compatibility_flags,
      bindings: o.vars,
      durableObjects: Object.fromEntries(
        bindings.map((b) => [b.name, { className: b.class_name, useSQLite: true }]),
      ),
      serviceBindings: Object.fromEntries(
        sample.oidc_tokens.map((t) => [
          t.binding,
          { name, entrypoint: "FakeOidc", props: { audience: t.audience } },
        ]),
      ),
    }),
  );
  const url = await mf.ready;
  return { base: url.origin, stop: () => mf.dispose() };
}

async function ready(proc: ChildProcess, logs: () => string): Promise<string> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) break;
    const base = /Ready on (http:\/\/127\.0\.0\.1:[1-9]\d*)/.exec(logs())?.[1];
    if (base) return base;
    await new Promise((r) => setTimeout(r, 100));
  }
  await stop(proc);
  throw new Error(`wrangler dev did not become ready\n${logs()}`);
}

async function stop(proc: ChildProcess): Promise<void> {
  const { pid } = proc;
  if (!pid || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  const kill = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {}
  };
  kill("SIGTERM");
  const force = setTimeout(() => kill("SIGKILL"), 3000);
  await exited;
  clearTimeout(force);
}
