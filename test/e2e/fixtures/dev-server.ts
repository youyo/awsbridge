// 試験用の wrangler の設定を作り、`wrangler dev` を起動する。
// 設定は見本（wrangler.team.jsonc）から互換フラグ・DO・migrations を読むので、見本が欠けると E2E が落ちる。
// port はすべて自動で割り当て、保存先は一時ディレクトリにする（同時に走るほかの E2E とぶつからない）。
import { type ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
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

export async function startTeamWorker(o: {
  /** この Worker だけが使う一時ディレクトリ */
  dir: string;
  name: string;
  bundlePath: string;
  profiles: unknown;
  vars: Record<string, string>;
}): Promise<Worker> {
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
        // 外へ通信しない（利用状況の送信・更新の確認・request.cf の取得を止める）
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_SEND_ERROR_REPORTS: "false",
        WRANGLER_HIDE_BANNER: "true",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
        WRANGLER_REGISTRY_PATH: join(o.dir, "registry"),
        MINIFLARE_REGISTRY_PATH: join(o.dir, "registry"),
        NO_COLOR: "1",
        FORCE_COLOR: "0",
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
