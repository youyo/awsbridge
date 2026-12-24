import { describe, expect, it } from "vitest";
import { MAX_POST_BYTES, readPostBody } from "../../src/post-body";

const post = (body: BodyInit | undefined, headers: Record<string, string> = {}) =>
  new Request("https://x.example/mcp", {
    method: "POST",
    headers,
    ...(body !== undefined ? { body, duplex: "half" } : {}),
  } as RequestInit);

describe("readPostBody", () => {
  it("上限は 32 MiB", () => {
    expect(MAX_POST_BYTES).toBe(32 * 1024 * 1024);
  });
  it("上限ちょうどは読める（多バイト文字もそのまま）", async () => {
    expect(await readPostBody(post("あい"), 6)).toBe("あい");
  });
  it("本文が無ければ空文字", async () => {
    expect(await readPostBody(post(undefined), 1)).toBe("");
  });
  it("実バイト数が上限を超えたら null", async () => {
    expect(await readPostBody(post("abcd"), 3)).toBeNull();
  });
  it("content-length の宣言が上限を超えたら null", async () => {
    expect(await readPostBody(post("a", { "content-length": "4" }), 3)).toBeNull();
  });
  it("読み取りに失敗したら例外", async () => {
    const stream = new ReadableStream({
      pull(c) {
        c.error(new Error("broken"));
      },
    });
    await expect(readPostBody(post(stream), 10)).rejects.toThrow("broken");
  });
});
