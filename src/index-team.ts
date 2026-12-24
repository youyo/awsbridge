// チーム方式を使う Worker の入口。/t/ で始まるパスだけをチームの入口で処理し、ほかは今の入口にそのまま渡す。
import teams from "awsbridge:teams";
import emailEntry from "./index";
import { createCredentialChain } from "./teams/credentials";
import { createTeamsHandler, type TeamsEnv } from "./teams/handler";
import { createAccountLimiter } from "./teams/limiter";
import { createMembershipChecker } from "./teams/membership";

export { AccountLimit, TeamMembership } from "./teams/durable-objects";

type TeamsHandler = ReturnType<typeof createTeamsHandler>;

const randomHex = (bytes: number): string =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

function connect(env: TeamsEnv): TeamsHandler {
  const { RELAY_TOKEN_READONLY: readonly, RELAY_TOKEN_POWERUSER: poweruser } = env;
  return createTeamsHandler({
    bundle: teams,
    chain: createCredentialChain({
      tokens: { ...(readonly && { readonly }), ...(poweruser && { poweruser }) },
      isolateId: randomHex(6),
      region: env.STS_REGION ?? "us-east-1",
      ...(env.STS_ENDPOINT ? { endpoint: env.STS_ENDPOINT } : {}),
    }),
    membership: createMembershipChecker(env.TEAM_MEMBERSHIP),
    limiter: createAccountLimiter(env.ACCOUNT_LIMIT),
  });
}

// 認証情報のキャッシュを持つ連鎖は、isolate に 1 つだけ作って使い回す。乱数は要求の中でしか作れない。
// コードが同じままバインディングだけが替わると isolate が使い回されうるので、env ごとに持つ。
// 未確認: 同じ isolate の要求には同じ env のオブジェクトが渡ることに頼っている（違えば STS を毎回呼ぶ）
const handlers = new WeakMap<TeamsEnv, TeamsHandler>();

function teamsHandler(env: TeamsEnv): TeamsHandler {
  let handler = handlers.get(env);
  if (!handler) {
    handler = connect(env);
    handlers.set(env, handler);
  }
  return handler;
}

export default {
  fetch(request, env, ctx): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/t/")) {
      return teamsHandler(env)(request, env, ctx);
    }
    return emailEntry.fetch(request, env);
  },
} satisfies ExportedHandler<TeamsEnv>;
