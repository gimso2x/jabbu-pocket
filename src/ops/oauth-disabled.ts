// OAuth 자격증명 비활성 장부: `omp usage --json`의 disabledCredentials를 프로바이더 단위로 세고, 처음 본 것만 알린다(순수 함수만).
import { PROVIDER_NAMES, type UsageResponse } from "../omp/usage-json";

/** 알린 프로바이더를 담는 장부 커서. 계정 이름은 담지 않는다(비밀·PII를 장부에 남기지 않는다). */
export const OAUTH_DISABLED_CURSOR = "oauth_disabled";

/** 장부 커서 문자열을 읽는다. 없거나 깨졌으면 `undefined`(첫 조회: 기록만 하고 알리지 않는다). */
export function parseDisabledTold(raw: string | undefined): string[] | undefined {
	if (raw === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(raw);
		if (!Array.isArray(value)) return undefined;
		const told = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
		return [...new Set(told)].sort();
	} catch {
		return undefined;
	}
}

/** 응답이 보고한 비활성 자격증명의 프로바이더(중복 제거·이름순). 응답은 계정 이름을 담지 않는다. */
export function disabledProvidersOf(response: UsageResponse): string[] {
	const providers = new Set<string>();
	for (const entry of response.disabledCredentials ?? []) {
		const provider = entry.provider.trim();
		if (provider !== "") providers.add(provider);
	}
	return [...providers].sort();
}

/** 지금 목록에 있는데 장부에 없는 프로바이더: 이번 조회에서 처음 본 것이다. */
export function newlyDisabled(told: readonly string[], current: readonly string[]): string[] {
	const known = new Set(told);
	return current.filter((provider) => !known.has(provider));
}

/** 다음 장부: 지금 목록에 남은 프로바이더 중 이미 알렸거나 이번에 알린 것만. 사라진 것은 빠져 다시 나타나면 또 알린다. */
export function withDisabledTold(
	told: readonly string[],
	current: readonly string[],
	alerted: readonly string[],
): string[] {
	const known = new Set([...told, ...alerted]);
	return current.filter((provider) => known.has(provider));
}

/** omp가 외부 도구(MCP) 로그인에 붙이는 키: `mcp_oauth:profile:<프로필>:<주소>`, 옛 모양 `mcp_oauth:<주소>`·`mcp_oauth_<임의값>`. */
const MCP_KEY = /^mcp_oauth[:_]/;

/** MCP 키에서 보여 줄 이름: 주소의 호스트. 주소를 못 읽으면 원래 키에서 계정(`…@`)과 쿼리·조각만 뺀다. */
function mcpDisplayName(key: string): string {
	const host = URL.parse(key.replace(/^mcp_oauth:(?:profile:[^:]*:)?/, ""))?.host;
	return host || key.replace(/[?#].*$/s, "").replace(/[^/]*@/g, "");
}

/** 알림 본문: 모델 계정과 외부 도구(MCP) 로그인을 나눠 쓴다. 표시 이름만 쓰고 계정 이름은 쓰지 않는다. */
export function formatDisabledNotice(providers: readonly string[]): string {
	const models = providers.filter((provider) => !MCP_KEY.test(provider));
	const tools = new Set(providers.filter((provider) => MCP_KEY.test(provider)).map(mcpDisplayName));
	const blocks: string[] = [];
	if (models.length > 0) {
		const names = models.map((provider) => {
			const name = PROVIDER_NAMES[provider];
			return name === undefined ? provider : `${name}(${provider})`;
		});
		blocks.push(
			`🔑 OMP OAuth 자격증명 비활성: ${names.join(", ")}\n재로그인하기 전까지 이 프로바이더의 계정은 \`omp usage\` 보고에서 빠집니다. \`omp login\`으로 다시 로그인해 주세요.`,
		);
	}
	if (tools.size > 0) {
		blocks.push(
			`🔌 외부 도구(MCP) 로그인 끊김: ${[...tools].join(", ")}\n모델 계정이나 사용량과는 상관없습니다. 이 도구를 이 로그인으로 쓰고 있을 때만 omp 대화창에서 \`/mcp reauth <서버 이름>\`으로 다시 로그인해 주세요.`,
		);
	}
	return blocks.join("\n\n");
}
