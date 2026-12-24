// E2E 専用の入口。本番の入口（src/index-team.ts）をそのまま通し、手元で用意できないものだけを差し替える:
// - Cloudflare の API の向き先（擬似の API にする。127.0.0.1 の外への通信は止める）
// - 所属の確かめ直しが見る時計（5 分を待たずに読み直させる）
// - oidc_tokens のバインディング（同じ名前の service binding で FakeOidc を呼ぶ）
// 本番の入口には、差し替えのための口を置かない。
import { env, WorkerEntrypoint } from "cloudflare:workers";
import entry, {
  AccountLimit,
  TeamMembership as ProductionTeamMembership,
} from "../../../src/index-team";
import type { TeamsEnv } from "../../../src/teams/handler";

interface E2eEnv extends TeamsEnv {
  /** 擬似のサーバー（http://127.0.0.1:<port>） */
  E2E_FAKE_BASE: string;
}

const CLOUDFLARE_API = "https://api.cloudflare.com/";
const realFetch = globalThis.fetch;

globalThis.fetch = ((input: Parameters<typeof realFetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (typeof input === "string" && input.startsWith(CLOUDFLARE_API)) {
    const fake = (env as unknown as E2eEnv).E2E_FAKE_BASE;
    return realFetch(`${fake}/cf-api/${input.slice(CLOUDFLARE_API.length)}`, init as never);
  }
  if (url.hostname !== "127.0.0.1") {
    console.error(`e2e: outbound request blocked host=${url.hostname}`);
    return Promise.reject(new Error("e2e: outbound request blocked"));
  }
  return realFetch(input, init as never);
}) as typeof fetch;

let clockOffsetMs = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockOffsetMs;

export { AccountLimit };

/** 本番の DO に、時計を進める口だけを足す。 */
export class TeamMembership extends ProductionTeamMembership {
  setClockOffset(offsetMs: number): void {
    clockOffsetMs = offsetMs;
  }
}

/** oidc_tokens のバインディングの代わり。試験用の鍵の JWT は擬似のサーバーが署名する。 */
export class FakeOidc extends WorkerEntrypoint<E2eEnv, { audience: string }> {
  async getToken(): Promise<string> {
    const { audience } = this.ctx.props;
    const res = await fetch(
      `${this.env.E2E_FAKE_BASE}/oidc-token?aud=${encodeURIComponent(audience)}`,
    );
    if (!res.ok) throw new Error("e2e: oidc token unavailable");
    return res.text();
  }
}

/** 受け手の取り消しを、元の本文に伝えない応答にする。 */
function withoutCancel(response: Response): Response {
  const reader = response.body?.getReader();
  if (!reader) return response;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (cancelled) return;
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      cancelled = true;
    },
  });
  return new Response(body, response);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__e2e/clock") {
      const stub = env.TEAM_MEMBERSHIP.getByName(url.searchParams.get("team") ?? "");
      await (stub as unknown as { setClockOffset(ms: number): Promise<void> }).setClockOffset(
        Number(url.searchParams.get("offsetMs")),
      );
      return new Response("ok");
    }
    // 背景の処理が残っている要求を作る。残っている間は、切断の後も要求の文脈が壊されず、
    // 止めていない上流への通信は生き続ける
    if (url.searchParams.has("e2e-background")) {
      ctx.waitUntil(new Promise((r) => setTimeout(r, 15_000)));
    }
    const response = await entry.fetch(request, env, ctx);
    // 切断のとき workerd は応答の本文も取り消す。それを本番の入口に伝えず、request.signal だけが残る状況を作る
    return url.searchParams.has("e2e-no-cancel") ? withoutCancel(response) : response;
  },
} satisfies ExportedHandler<E2eEnv>;
