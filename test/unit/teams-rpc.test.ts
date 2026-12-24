import { describe, expect, it } from "vitest";
import {
  classifyRpc,
  denyMembership,
  denyOverload,
  denySelection,
  listProfilesResponse,
  listToolCall,
  type RpcShape,
} from "../../src/teams/rpc";
import type { TeamProfilesListing } from "../../src/teams/selection";

const req = (id: unknown = 1, method: unknown = "tools/call") => ({ jsonrpc: "2.0", id, method });
const note = { jsonrpc: "2.0", method: "notifications/initialized" };

describe("classifyRpc", () => {
  it("POST の単独のオブジェクトで method が文字列、id が文字列か数なら request", () => {
    expect(classifyRpc("POST", req(1))).toEqual({ kind: "request", id: 1 });
    expect(classifyRpc("post", req("a"))).toEqual({ kind: "request", id: "a" });
    expect(classifyRpc("POST", req(0))).toEqual({ kind: "request", id: 0 });
  });

  it("それ以外の単独のオブジェクトは notification", () => {
    for (const rpc of [note, req(null), req({}), req(1, 2), { id: 1, result: {} }, {}]) {
      expect(classifyRpc("POST", rpc), JSON.stringify(rpc)).toEqual({ kind: "notification" });
    }
  });

  it("配列は batch。ids は request に当たる要素の id", () => {
    expect(classifyRpc("POST", [req(1), note, req("b"), 3, null, [req(9)]])).toEqual({
      kind: "batch",
      ids: [1, "b"],
    });
    expect(classifyRpc("POST", [note])).toEqual({ kind: "batch", ids: [] });
    expect(classifyRpc("POST", [])).toEqual({ kind: "batch", ids: [] });
  });

  it("POST 以外・読めない本文・オブジェクトでない JSON は none", () => {
    expect(classifyRpc("GET", req(1))).toEqual({ kind: "none" });
    expect(classifyRpc("DELETE", [req(1)])).toEqual({ kind: "none" });
    for (const rpc of [undefined, null, 1, "x", true]) {
      expect(classifyRpc("POST", rpc), String(rpc)).toEqual({ kind: "none" });
    }
  });
});

const shapes: Record<string, RpcShape> = {
  request: { kind: "request", id: "r1" },
  notification: { kind: "notification" },
  none: { kind: "none" },
  "batch（id あり）": { kind: "batch", ids: [1, "b"] },
  "batch（id なし）": { kind: "batch", ids: [] },
};
const error = (id: unknown, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});
const bodyFor = (shape: string, code: number, message: string) => {
  if (shape === "request") return error("r1", code, message);
  if (shape === "batch（id あり）") return [error(1, code, message), error("b", code, message)];
  return error(null, code, message);
};

describe("denyMembership", () => {
  const MESSAGE = "team membership could not be confirmed";
  const table = [
    ["request", 200, 503, 500],
    ["notification", 403, 503, 500],
    ["none", 403, 503, 500],
    ["batch（id あり）", 200, 503, 500],
    ["batch（id なし）", 403, 503, 500],
  ] as const;

  for (const [shape, notMember, unavailable, misconfigured] of table) {
    it.each([
      ["not_member", notMember],
      ["unavailable", unavailable],
      ["misconfigured", misconfigured],
    ] as const)(`${shape} / %s`, async (result, status) => {
      const res = denyMembership(shapes[shape] as RpcShape, result);
      expect(res.status).toBe(status);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.json()).toEqual(bodyFor(shape, -32050, MESSAGE));
    });
  }
});

describe("denyOverload", () => {
  const MESSAGE = "too many requests";

  it.each(Object.keys(shapes))("%s は 429 と Retry-After と -32051", async (shape) => {
    const res = denyOverload(shapes[shape] as RpcShape, 3);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual(bodyFor(shape, -32051, MESSAGE));
  });

  it("Retry-After は 1 以上の整数の秒", () => {
    const retryAfter = (s: number) => denyOverload({ kind: "none" }, s).headers.get("retry-after");
    expect(retryAfter(0)).toBe("1");
    expect(retryAfter(-5)).toBe("1");
    expect(retryAfter(0.2)).toBe("1");
    expect(retryAfter(2.1)).toBe("3");
    expect(retryAfter(Number.NaN)).toBe("1");
    expect(retryAfter(Number.POSITIVE_INFINITY)).toBe("1");
  });
});

const listing: TeamProfilesListing = {
  default: "prod-app_readonly",
  profiles: [
    {
      name: "prod-app_readonly",
      account: "prod-app",
      profile: "readonly",
      role: "readonly",
      description: "r",
    },
    {
      name: "prod-app_athena-query",
      account: "prod-app",
      profile: "athena-query",
      role: "poweruser",
      description: "q",
      flags: ["cost"],
    },
  ],
};

describe("listToolCall", () => {
  const call = (name: string, id?: unknown) => ({
    jsonrpc: "2.0",
    ...(id === undefined ? {} : { id }),
    method: "tools/call",
    params: { name },
  });

  it("単独の list_aws_profiles は single", () => {
    expect(listToolCall(call("list_aws_profiles", 7))).toEqual({ kind: "single", id: 7 });
    expect(listToolCall(call("list_aws_profiles"))).toEqual({ kind: "single", id: null });
    expect(listToolCall(call("list_aws_profiles", { a: 1 }))).toEqual({ kind: "single", id: null });
  });

  it("バッチに含まれれば batch", () => {
    expect(listToolCall([note, call("list_aws_profiles", 1)])).toEqual({ kind: "batch" });
  });

  it("ほかは undefined", () => {
    for (const rpc of [
      call("other", 1),
      [call("other", 1)],
      { method: "tools/list" },
      { method: "tools/call" },
      undefined,
      null,
    ]) {
      expect(listToolCall(rpc), JSON.stringify(rpc)).toBeUndefined();
    }
  });
});

describe("listProfilesResponse", () => {
  it("content と structuredContent に一覧を入れた 200 のツール結果", async () => {
    const res = listProfilesResponse(7, listing);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [{ type: "text", text: JSON.stringify(listing) }],
        structuredContent: listing,
      },
    });
  });
});

describe("denySelection", () => {
  const names = "prod-app_readonly, prod-app_athena-query";
  const text = (code: string) =>
    `${code}: aws_profile に指定できるプロファイル: ${names}。省略すると既定の prod-app_readonly を使う。一覧は list_aws_profiles ツールでも取得できる。`;

  it.each(["unknown_aws_profile", "invalid_aws_profile"] as const)(
    "単独の tools/call の %s は 200 の isError（使える名前つき）",
    async (code) => {
      const res = denySelection(req("x"), code, listing);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        id: "x",
        result: { isError: true, content: [{ type: "text", text: text(code) }] },
      });
    },
  );

  it("id の無い単独の tools/call は id が null", async () => {
    const res = denySelection({ method: "tools/call" }, "unknown_aws_profile", listing);
    expect(((await res.json()) as { id: unknown }).id).toBeNull();
  });

  it.each(["unknown_aws_profile", "invalid_aws_profile", "batch_not_supported"] as const)(
    "バッチの %s は 400",
    async (code) => {
      const res = denySelection([req(1)], code, listing);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.json()).toEqual({ error: code });
    },
  );

  it("batch_not_supported と、tools/call でない要求は 400", async () => {
    expect(denySelection(req(1), "batch_not_supported", listing).status).toBe(400);
    const res = denySelection(req(1, "tools/list"), "unknown_aws_profile", listing);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "unknown_aws_profile" });
  });
});
