import type { LanePrWatch } from "../store/lane-meta";
import type { PrTools } from "./pr";

/**
 * 변경 프로브: GraphQL 한 번으로 PR의 head·상태·갱신 시각·CI 롤업 상태를 읽고, 지난번 마크(`LanePrWatch.probe`)와
 * 같으면 상세 REST 읽기를 건너뛴다. 프로브가 못 보는 변화(롤업이 같은 채로 새 체크가 실패하는 등)는
 * `PR_PROBE_FULL_MS`마다 상세를 다시 읽어 줍는다. 프로브가 실패하면 상세 읽기가 그대로 답한다.
 */

/** `gh api graphql` 한 번: 질의와 변수로 JSON 하나를 돌려준다. */
export type Graphql = (query: string, variables: Record<string, string | number>) => Promise<unknown>;

/** 프로브가 본 PR의 갱신 시각과 CI 롤업 상태(`LanePrWatch.probe`). */
export type PrProbeMark = { readonly updatedAt: string; readonly checks: string };

/** 마지막 상세 읽기에서 이만큼 지나면 프로브를 믿지 않고 상세를 다시 읽는다. */
export const PR_PROBE_FULL_MS = 30 * 60_000;

const PROBE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      state
      updatedAt
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
            }
          }
        }
      }
    }
  }
}`;

const HEX40 = /^[0-9a-f]{40}$/;
const STATES: Record<string, LanePrWatch["state"]> = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };

const obj = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

type Facts = { readonly head: string; readonly state: LanePrWatch["state"]; readonly mark: PrProbeMark };

/** 응답에서 PR 하나의 사실만 꺼낸다: 모자란 응답은 상세 읽기로 넘긴다(던진다). */
function factsOf(body: unknown): Facts {
	const row = obj(obj(obj(body)?.data)?.repository)?.pullRequest;
	const pull = obj(row);
	if (pull === undefined) throw new Error("graphql: pull request missing");
	const head = pull.headRefOid;
	const state = typeof pull.state === "string" ? STATES[pull.state] : undefined;
	if (typeof head !== "string" || !HEX40.test(head) || state === undefined || typeof pull.updatedAt !== "string") {
		throw new Error("graphql: incomplete pull request");
	}
	const nodes = obj(pull.commits)?.nodes;
	const node = Array.isArray(nodes) ? obj(nodes[0]) : undefined;
	const rollup = obj(obj(node)?.commit)?.statusCheckRollup;
	const checks = obj(rollup)?.state;
	return {
		head,
		state,
		mark: { updatedAt: pull.updatedAt, checks: typeof checks === "string" ? checks : "" },
	};
}

export type ProbeResult =
	/** 바뀐 것이 없다: `entry`가 이번 패스의 커서다. */
	| { readonly same: true; readonly entry: LanePrWatch }
	/** 상세를 읽어야 한다(바뀜·첫 읽기·주기 도달·프로브 실패). `mark`가 있으면 그 읽기에 남긴다. */
	| { readonly same: false; readonly mark?: PrProbeMark };

/**
 * 변경 프로브 한 번. `same: true`면 상세 REST 읽기를 건너뛰고 `entry`(`polledAt`만 옮기고 상세 읽기 시각은 그대로)를
 * 쓴다. 프로브 실패·주기 도달은 `same: false`이며, 프로브 실패는 경고하지 않는다(상세 읽기가 자기 실패를 알린다).
 */
export const probePass = async (input: {
	graphql: Graphql;
	ref: { readonly repo: string; readonly number: number };
	prev: LanePrWatch | undefined;
	now: string;
}): Promise<ProbeResult> => {
	let facts: Facts;
	try {
		const [owner = "", name = ""] = input.ref.repo.split("/");
		const variables = { owner, name, number: input.ref.number };
		facts = factsOf(await input.graphql(PROBE_QUERY, variables));
	} catch {
		// 프로브는 최적화일 뿐이다: 못 읽으면 상세 읽기가 답한다.
		return { same: false };
	}
	const prev = input.prev;
	// 마지막 상세 읽기가 오래되면 프로브가 못 보는 변화를 줍는다(마크가 없는 옛 커서도 이번에 읽는다).
	const lastFull = prev === undefined ? Number.NaN : Date.parse(prev.fullAt ?? prev.polledAt);
	const due = !Number.isFinite(lastFull) || Date.parse(input.now) - lastFull >= PR_PROBE_FULL_MS;
	const same =
		prev !== undefined &&
		!due &&
		prev.head === facts.head &&
		prev.state === facts.state &&
		prev.probe !== undefined &&
		prev.probe.updatedAt === facts.mark.updatedAt &&
		prev.probe.checks === facts.mark.checks;
	if (prev === undefined || !same) return { same: false, mark: facts.mark };
	return {
		same: true,
		entry: { ...prev, polledAt: input.now, fullAt: prev.fullAt ?? prev.polledAt, probe: facts.mark },
	};
};

/** `gh api graphql -f query=… -F <var>=…` as a JSON reader; a failure message carries the start of gh's stderr. */
export const ghGraphqlOf =
	(tools: PrTools, run: { cwd: string; signal: AbortSignal }): Graphql =>
	async (query, variables) => {
		const args = ["api", "graphql", "-f", `query=${query}`];
		for (const [key, value] of Object.entries(variables)) {
			args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
		}
		const result = await tools.gh(args, run);
		if (result.code !== 0) {
			throw new Error(`gh api graphql: exit ${result.code}: ${result.stderr.trim().slice(0, 300)}`);
		}
		try {
			return JSON.parse(result.stdout) as unknown;
		} catch {
			throw new Error("gh api graphql: invalid JSON");
		}
	};
