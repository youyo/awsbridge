import { describe, expect, it, vi } from "vitest";
import type { ProfilesConfig } from "../../src/profiles";
import { proxyToAwsMcp } from "../../src/proxy";
import { DEFAULT_ACCOUNT_LIMITS } from "../../src/teams/constants";
import { resolveTarget, TEAM_TOOLS_LIST_TEXT } from "../../src/teams/selection";
import type { TeamsBundle } from "../../src/teams/types";
import { rewriteToolsListResponse } from "../../src/toolslist";

const config: ProfilesConfig = { default: "prod-app_readonly", profiles: {} };
const text = { awsProfile: "差し替えた引数の説明", listTool: "差し替えた一覧の説明" };
const upstream = () =>
  new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "a", inputSchema: { type: "object", properties: {} } }] },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const bodyWith = (awsProfile: string, listTool: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      tools: [
        {
          name: "a",
          inputSchema: {
            type: "object",
            properties: { aws_profile: { type: "string", description: awsProfile } },
          },
        },
        {
          name: "list_aws_profiles",
          description: listTool,
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    },
  });

const CURRENT_AWS_PROFILE =
  "使う AWS アカウント / ロールのプロファイル名。使えるプロファイルは list_aws_profiles ツールで取得する。省略すると既定のプロファイルを使う。";
const CURRENT_LIST_TOOL =
  "aws_profile に指定できるプロファイルの一覧（名前と説明）と、省略時に使われる既定のプロファイル名を返す。";

const proxy = (extra: { toolsListText?: typeof text; rpc?: unknown }) => {
  const sent: string[] = [];
  const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
    sent.push(await (input as Request).text());
    return upstream();
  }) as unknown as typeof fetch;
  const res = proxyToAwsMcp(
    new Request("https://gw.example.com/t/team-a/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
    {
      credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "s", sessionToken: "t" },
      upstreamUrl: "https://aws-mcp.example.com/mcp",
      signingRegion: "us-east-1",
      targetRegion: "ap-northeast-1",
      rpc: extra.rpc ?? { jsonrpc: "2.0", id: 1, method: "tools/list" },
      profiles: config,
      fetch: fakeFetch,
      ...(extra.toolsListText ? { toolsListText: extra.toolsListText } : {}),
    },
  );
  return { res, sent };
};

describe("tools/list の説明文の差し替え", () => {
  it("省略すれば今と 1 文字も変わらない（rewriteToolsListResponse）", async () => {
    const res = await rewriteToolsListResponse(upstream(), config, 1);
    expect(await res.text()).toBe(bodyWith(CURRENT_AWS_PROFILE, CURRENT_LIST_TOOL));
  });

  it("省略すれば今と 1 文字も変わらない（proxyToAwsMcp）", async () => {
    expect(await (await proxy({}).res).text()).toBe(
      bodyWith(CURRENT_AWS_PROFILE, CURRENT_LIST_TOOL),
    );
  });

  it("指定すれば引数と一覧ツールの説明だけが替わる", async () => {
    const res = await rewriteToolsListResponse(upstream(), config, 1, true, text);
    expect(await res.text()).toBe(bodyWith(text.awsProfile, text.listTool));
  });

  it("proxyToAwsMcp の toolsListText が応答に使われる", async () => {
    expect(await (await proxy({ toolsListText: text }).res).text()).toBe(
      bodyWith(text.awsProfile, text.listTool),
    );
  });

  it("差し替えは次の呼び出し（省略）に残らない", async () => {
    await rewriteToolsListResponse(upstream(), config, 1, true, text);
    const res = await rewriteToolsListResponse(upstream(), config, 1);
    expect(await res.text()).toBe(bodyWith(CURRENT_AWS_PROFILE, CURRENT_LIST_TOOL));
  });

  it("チーム用の説明文は固定で、用途の指定の仕方を伝える", () => {
    expect(TEAM_TOOLS_LIST_TEXT.awsProfile).toBe(
      "`<アカウント>_<用途>`。読むときは `_readonly`。変えるときだけ、その操作の用途を要求ごとに指定する。一覧は list_aws_profiles。省略すると既定の readonly",
    );
    expect(TEAM_TOOLS_LIST_TEXT.listTool).toContain("既定");
  });
});

describe("選択の後の中継", () => {
  it("aws_profile は上流の本文に出ない", async () => {
    const bundle: TeamsBundle = {
      formatVersion: 1,
      accounts: {
        "prod-app": {
          relayRoleArn: "arn:aws:iam::111122223333:role/relay",
          roleArns: { readonly: "arn:aws:iam::111122223333:role/readonly" },
          limits: { ...DEFAULT_ACCOUNT_LIMITS },
        },
      },
      profiles: {},
      teams: {
        "team-a": {
          access: { accountId: "a", appId: "b", aud: "c", policyId: "d" },
          configVersion: "v",
          default: "prod-app_readonly",
          grants: { "prod-app": ["readonly"] },
        },
      },
    };
    const call = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "a", arguments: { aws_profile: "prod-app_readonly", x: id } },
    });
    for (const rpc of [call(1), [call(2), call(3)]]) {
      expect(resolveTarget(bundle, "team-a", rpc).kind).toBe("target");
      const { res, sent } = proxy({ rpc });
      await res;
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain("aws_profile");
      expect(sent[0]).toContain('"x":');
    }
  });
});
