import { describe, expect, it } from "vitest";
import {
  CHILD_MAX_SECONDS,
  CHILD_MIN_SECONDS,
  CHILD_REFRESH_SECONDS,
  DENY_OUTSIDE_AWS_MCP_STATEMENT,
  PARENT_MARGIN_SECONDS,
  READONLY_CHILD_POLICY,
  SESSION_SECONDS,
} from "../../src/teams/constants";

const EXPECTED_POLICY =
  '{"Version":"2012-10-17","Statement":[' +
  '{"Effect":"Allow","Action":"*","Resource":"*"},' +
  '{"Sid":"DenyOutsideAwsMcpChild","Effect":"Deny","Action":"*","Resource":"*",' +
  '"Condition":{"StringNotEquals":{"aws:CalledViaAWSMCP":"aws-mcp.amazonaws.com"}}}' +
  "]}";

describe("readonly の子に渡す固定の Policy", () => {
  it("仕様の文字列と一致し、242 文字", () => {
    expect(READONLY_CHILD_POLICY).toBe(EXPECTED_POLICY);
    expect(READONLY_CHILD_POLICY).toHaveLength(242);
  });
  it("Deny の文は、poweruser の用途の Policy に足すと区切りを含めて 157 文字増える", () => {
    expect(JSON.stringify(DENY_OUTSIDE_AWS_MCP_STATEMENT).length + 1).toBe(157);
  });
});

describe("期間の不変条件", () => {
  it("readonly の子の最短は、更新を始める残りより長い（Cmin > Cref）", () => {
    expect(CHILD_MIN_SECONDS).toBeGreaterThan(CHILD_REFRESH_SECONDS);
  });
  it("親を取り直した直後の子は最長の期間になる", () => {
    expect(Math.min(CHILD_MAX_SECONDS, SESSION_SECONDS - PARENT_MARGIN_SECONDS)).toBe(600);
  });
});
