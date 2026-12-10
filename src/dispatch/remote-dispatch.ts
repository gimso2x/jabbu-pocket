import type { WorkerAgyConfig } from "../config";
import type { DispatchHostConfig, DispatchPoolConfig } from "../config-dispatch-hosts";
import type { LaneLandRepoConfig } from "../config-validate";
import { sweepStaleRemoteQa } from "../lanes/qa-remote-sweep";
import type { LaneModelTiers } from "../model-tiers";
import type { ProcessRunner } from "../omp/process-runner-types";
import { DEFAULT_MAX_WORKERS, defaultRemoteProbeCache, type RemoteProbeCache } from "../ops/remote-capacity";
import { redact } from "../redact";
import type { HerdrPromptInput } from "../store/db-rows";
import { resolveTaskBase } from "../tasks/base-ref";
import { resolveTaskBranch } from "../tasks/branch";
import { agyOccupant, startTask, type TaskDispatchDeps, taskSummaryLine } from "../tasks/dispatch";
import type { NewTaskSpec } from "../tasks/docs";
import { pickTaskHost } from "../tasks/host-picker";
import { notePrompt } from "../tasks/prompt-notes";
import { type SyncLocalBaseResult, syncLocalBaseToRemote } from "../tasks/remote-base-sync";
import { applyRiskFloor } from "../tasks/risk-floor";
import {
	hasSshOmpHost,
	isSshOmpHost,
	type SshOmpRow,
	sshOmpHostOptions,
	sshOmpRuntime,
} from "../tasks/ssh-omp-runtime";
import { resolveAgyWorker, resolveWorkerTier } from "../tasks/worker-tier";
import type { BoardLinkResolver } from "./board";
import {
	herdrAgentExists,
	herdrPromptExisting,
	herdrReadAgent,
	OWNER_NAME_PATTERN,
	START_HERDR_TIMEOUT_MS,
} from "./omp";
import { preflightedStart } from "./remote-preflight";
import { secretsCwdProblem } from "./secrets-cwd";

export interface RemoteHostDispatchInput {
	host: string;
	hostEntry: DispatchHostConfig | undefined;
	knownHosts: readonly string[];
	name: string | undefined;
	givenCwd: string | undefined;
	task: string | undefined;
	taskDeps: TaskDispatchDeps | undefined;
	workspaceDir: string;
	originKey: string;
	signal: AbortSignal;
	/** The bot's `ompProfile`: an ssh-omp host without its own profile runs under this one. */
	botOmpProfile?: string;
	run?: ProcessRunner;
	boardLink?: BoardLinkResolver;
	recordPrompt?: (input: HerdrPromptInput) => void;
	gateWork: (text: string, signal: AbortSignal) => Promise<{ suffix: string }>;
	taskNameStartRefusal: (name: string) => string;
	isTaskAgentName: (name: string) => boolean;
	log: TaskDispatchDeps["log"] & { warn(event: string, fields?: Record<string, unknown>): void };
}

/** Handles `jabbu_dispatch { host, name, task? }` uniformly for `herdr` and `ssh-omp` remote hosts. */
export async function remoteHostDispatch(input: RemoteHostDispatchInput): Promise<string> {
	const { host, hostEntry, knownHosts, name, givenCwd, task, taskDeps, originKey, signal, log } = input;
	if (hostEntry === undefined)
		throw new Error(`알 수 없는 호스트: ${host} (등록된 호스트: ${knownHosts.join(", ") || "없음"})`);
	if (name === undefined) throw new Error("원격 실행에는 name이 필요합니다");
	if (!OWNER_NAME_PATTERN.test(name)) throw new Error(`name은 소문자·숫자·-·_ 32자 이내여야 합니다: ${name}`);
	const cwd = givenCwd ?? hostEntry.workDir ?? "~";
	const sshOmp = isSshOmpHost(hostEntry);
	const sshRow: SshOmpRow = { agent: name, worktree: cwd, workerModel: null };
	const sshRt = sshOmp
		? sshOmpRuntime<SshOmpRow>(() =>
				sshOmpHostOptions(hostEntry, {
					...(input.run === undefined ? {} : { run: input.run }),
					...(input.botOmpProfile === undefined ? {} : { botOmpProfile: input.botOmpProfile }),
				}),
			)
		: undefined;
	const sshOptions = {
		cwd: input.workspaceDir,
		timeoutMs: START_HERDR_TIMEOUT_MS,
		sshTarget: hostEntry.ssh,
		...(input.run === undefined ? {} : { run: input.run }),
		...(hostEntry.herdrBin === undefined ? {} : { herdrBin: hostEntry.herdrBin }),
	};
	const noteDeps = { ...(input.recordPrompt === undefined ? {} : { recordPrompt: input.recordPrompt }), log };
	if (task === undefined || task === "") {
		const read = sshRt ? await sshRt.read(sshRow) : await herdrReadAgent(name, sshOptions);
		if (!read.ok) return `읽기 실패: ${read.error ?? "unknown"}`;
		const summary = taskDeps === undefined ? undefined : await taskSummaryLine(taskDeps, name, host);
		return `▸ ${host}/${name} 최근 출력:\n${redact(read.output ?? "")}${summary === undefined ? "" : `\n${summary}`}`;
	}
	const closedRow = taskDeps?.ledger?.getByAgent?.(name, host);
	if (closedRow !== undefined && (closedRow.status === "done" || closedRow.status === "cancelled"))
		throw new Error(`${closedRow.taskId}는 이미 ${closedRow.status}로 닫힌 작업입니다`);
	const gate = await input.gateWork(task, signal);
	const existing = sshRt ? await sshRt.exists(sshRow) : await herdrAgentExists(name, sshOptions);
	if (!existing.ok) return `시작 실패: ${existing.error}`;
	if (existing.exists) {
		const follow = sshRt ? await sshRt.prompt(sshRow, task) : await herdrPromptExisting(name, task, sshOptions);
		const check = `진행 확인: jabbu_dispatch {host:"${host}", name:"${name}"}`;
		if (follow.ok || follow.unconfirmed === true)
			notePrompt(noteDeps, { host, agent: name, kind: "followup", text: task, originKey });
		if (follow.ok === false && follow.unconfirmed === true) {
			log.warn("dispatch_remote_prompt_unconfirmed", { host, agent: name, error: follow.error });
			return `전달은 했지만 작업 시작이 확인되지 않았습니다(${follow.error.replace("agent prompt unconfirmed: ", "")}). ${check}${gate.suffix}`;
		}
		if (!follow.ok) return `전달 실패: ${follow.error ?? "unknown"}`;
		log.info("dispatch_remote_prompted", { host, agent: name });
		return `후속 지시를 ${host}/${name}에 전달했습니다. ${check}${gate.suffix}`;
	}
	if (input.isTaskAgentName(name)) throw new Error(input.taskNameStartRefusal(name));
	const start = await preflightedStart({
		...{ host, entry: hostEntry, name, task, cwd, signal, sshRt, sshRow },
		workspaceDir: input.workspaceDir,
		...(input.botOmpProfile === undefined ? {} : { botOmpProfile: input.botOmpProfile }),
		run: input.run,
		now: taskDeps?.now,
		herdrOptions: { ...sshOptions, signal },
	});
	if (!start.ok) return start.error;
	notePrompt(noteDeps, { host, agent: name, kind: "start", text: task, originKey });
	log.info("dispatch_remote_started", { host, agent: name, cwd: start.cwd });
	const link = sshRt || input.boardLink === undefined ? undefined : await input.boardLink(host, start.paneId);
	return (
		[
			`${host}에서 ${name} 에이전트를 시작했습니다 (cwd ${start.cwd}${sshRt ? ", ssh-omp" : `, pane ${start.paneId}`}).`,
			...(link === undefined ? [] : [`진행 보기: ${link}`]),
			`오너에게는 이 모양으로 접수를 알린다: 첫 줄 '\`${host}\`에서 \`${name}\`(<제목>)가 맡았습니다. 결정이 필요하거나 끝나면 이 스레드로 알려 드립니다.'${link === undefined ? "" : ", 다음 줄 '진행 보기: <위 링크>'"}, 빈 줄 뒤 '[목표] <한 문장>'과 '[가정] <오너 대신 정한 해석, 없으면 없음>'. 그 밖의 과정은 쓰지 않는다.`,
			`후속 지시·진행 확인은 jabbu_dispatch {host:"${host}", name:"${name}"} 로.`,
		].join("\n") + gate.suffix
	);
}

export interface NewTaskSpecDispatchInput {
	rawHost: string | undefined;
	spec: NewTaskSpec;
	workerKind: "agy" | undefined;
	task: string | undefined;
	force: boolean;
	herdrOn: boolean;
	hosts: Record<string, DispatchHostConfig> | undefined;
	dispatchPool: DispatchPoolConfig | undefined;
	laneLand: Record<string, LaneLandRepoConfig> | undefined;
	laneModels: LaneModelTiers | undefined;
	workerAgy: WorkerAgyConfig | undefined;
	probeCache: RemoteProbeCache | undefined;
	run: ProcessRunner | undefined;
	homeDir: string;
	originKey: string;
	herdrOffMessage: string;
	taskDeps: TaskDispatchDeps;
	gateWork: (text: string | undefined, signal: AbortSignal) => Promise<{ suffix: string; approved: boolean }>;
	signal: AbortSignal;
}

/** Picks target host (`dispatchPool` / explicit / `local`), runs safety checks and starts a new `[TASK]`. */
export async function dispatchNewTaskSpec(input: NewTaskSpecDispatchInput): Promise<string> {
	const { rawHost, spec, workerKind, task, force, herdrOn, hosts, taskDeps } = input;
	const cache = input.probeCache ?? defaultRemoteProbeCache;
	// Pre-pick reservation counts: the re-check compares against these (a concurrent pick shares the probe snapshot).
	const reservedBefore = new Map(Object.keys(hosts ?? {}).map((host) => [host, cache.inflightCount(host)] as const));
	let reservedHost: string | null = null;
	const releaseReservation = (): void => {
		if (reservedHost !== null) cache.noteInflightEnded(reservedHost);
		reservedHost = null;
	};
	let picked = await pickTaskHost({
		requestedHost: rawHost,
		specRepo: spec.repo,
		workerKind,
		herdrOn,
		localRunnable: herdrOn || taskDeps.headless !== undefined,
		recordsRepo: taskDeps.recordsRepo,
		dispatchPool: input.dispatchPool,
		dispatchHosts: hosts,
		lanesLand: input.laneLand,
		localActiveWorkers: taskDeps.ledger.listActive().filter((row) => row.host === null).length,
		hostLoad: taskDeps.hostLoad,
		diskHeadroom: taskDeps.diskHeadroom,
		hostSessions: taskDeps.hostSessions,
		probeCache: input.probeCache,
		run: input.run,
		now: taskDeps.now,
	});
	const resolvedHost = picked.kind === "picked" ? picked.host : picked.fallback.host;
	const resolvedRepo = picked.kind === "picked" ? picked.repo : picked.fallback.repo;
	const mappedProblem = secretsCwdProblem(resolvedRepo, resolvedHost !== null, input.homeDir);
	if (mappedProblem !== undefined) throw new Error(mappedProblem);
	const resolvedHostEntry =
		resolvedHost !== null && Object.hasOwn(hosts ?? {}, resolvedHost) ? hosts?.[resolvedHost] : undefined;
	if (
		resolvedHost !== null &&
		!herdrOn &&
		!isSshOmpHost(resolvedHostEntry) &&
		!(resolvedHostEntry === undefined && hasSshOmpHost(hosts))
	) {
		throw new Error(input.herdrOffMessage);
	}
	// Before the approval card: a refused branch/base must not raise one (nothing is reserved yet).
	resolveTaskBranch(resolvedHostEntry?.branchRules, resolvedRepo, spec.branch);
	resolveTaskBase(resolvedHostEntry?.branchRules, resolvedRepo, spec.base);
	// Reserve the picked host before the approval card, so a second pick during the approval wait sees it.
	// The re-check closes the shared-snapshot race (r74 F2): the second of two overlapping picks is refused.
	if (picked.kind === "picked" && picked.auto && picked.host !== null) {
		const host = picked.host;
		cache.noteInflightStarted(host);
		const winner = picked.candidates.find((candidate) => candidate.host === host);
		const maxWorkers = hosts?.[host]?.pool?.maxWorkers ?? DEFAULT_MAX_WORKERS;
		const total = (winner?.activeWorkers ?? 0) + (cache.inflightCount(host) - (reservedBefore.get(host) ?? 0));
		if (total > maxWorkers) {
			cache.noteInflightEnded(host);
			picked = {
				kind: "refused",
				reasons: [`${host}: activeWorkers ${total}/${maxWorkers}`],
				candidates: picked.candidates,
				fallback: { host, repo: picked.repo },
			};
		} else reservedHost = host;
	}
	const topics = [spec.title, spec.goal, ...spec.scope, spec.background, spec.assumptions].filter(
		(topic): topic is string => topic !== undefined,
	);
	const refusePoolNow = picked.kind === "refused" && (!force || taskDeps.confirmForce === undefined);
	const gate = refusePoolNow
		? { suffix: "", approved: false }
		: await input
				.gateWork(task === undefined || task === "" ? undefined : [task, ...topics].join("\n"), input.signal)
				.catch((error: unknown) => {
					releaseReservation();
					throw error;
				});
	const approvedRisk = gate.approved && ["L0", "L1", "L2"].includes(spec.risk) ? "L3" : spec.risk;
	const floored = applyRiskFloor(approvedRisk, topics);
	if (floored.note !== undefined)
		taskDeps.log.info("dispatch_risk_floor_raised", { origin: input.originKey, from: approvedRisk, to: floored.risk });
	const tier = resolveWorkerTier(floored.risk, spec, input.laneModels);
	const agyOptions = {
		risk: floored.risk,
		host: resolvedHost,
		agy: input.workerAgy,
		busy: agyOccupant(taskDeps.ledger),
		runtime: herdrOn || taskDeps.headless !== undefined,
	};
	const worker = workerKind === "agy" ? resolveAgyWorker(tier, agyOptions) : tier;
	let startDeps = taskDeps;
	if (picked.kind === "refused") {
		const quotaHold = taskDeps.quotaRefusal?.(worker.model ?? undefined);
		const reasons = [...(quotaHold === undefined ? [] : [quotaHold]), ...picked.reasons];
		const confirmed = force && taskDeps.confirmForce !== undefined && (await taskDeps.confirmForce(reasons));
		if (!confirmed) {
			taskDeps.log.warn("task_start_refused_pool", { repo: spec.repo, reasons });
			return `시작 거부: ${reasons.join(", ")}`;
		}
		// A force-confirmed fallback start reserves its host too, so two confirmed dispatches cannot overfill it (r74 F7).
		if (picked.fallback.host !== null) {
			reservedHost = picked.fallback.host;
			cache.noteInflightStarted(reservedHost);
		}
		startDeps = { ...taskDeps, confirmForce: async () => true };
	} else if (picked.auto) {
		taskDeps.log.info("dispatch_pool_picked", {
			origin: input.originKey,
			host: resolvedHost ?? "local",
			score: picked.score,
			reason: picked.reason,
		});
	}
	// Task-only hosts never see a QA run: sweep here so leaked temp base refs are collected (r73 F3).
	if (resolvedHost !== null && resolvedHostEntry !== undefined)
		await sweepStaleRemoteQa({
			sshTarget: resolvedHostEntry.ssh,
			remoteRepo: resolvedRepo,
			hostName: resolvedHost,
			deps: { ...(input.run === undefined ? {} : { run: input.run }), log: taskDeps.log },
		});
	let synced: SyncLocalBaseResult | undefined;
	let started = "";
	try {
		synced =
			resolvedHost !== null && resolvedHostEntry !== undefined
				? await syncLocalBaseToRemote({
						localRepo: spec.repo,
						remoteRepo: resolvedRepo,
						sshTarget: resolvedHostEntry.ssh,
						baseRef: resolveTaskBase(resolvedHostEntry.branchRules, resolvedRepo, spec.base),
						...(input.run === undefined ? {} : { run: input.run }),
					})
				: { ok: true as const };
		if (synced.ok) {
			started = await startTask(startDeps, {
				spec: {
					...spec,
					repo: resolvedRepo,
					risk: floored.risk,
					...(synced.syncedSha === undefined ? {} : { base: synced.syncedSha }),
				},
				task,
				host: resolvedHost,
				worker,
				force,
			});
		}
	} finally {
		// A sync throw/failure is a start failure too: release, don't leak; cleanup only on a synced base.
		if (synced?.ok && (await synced.cleanup?.()) === false)
			taskDeps.log.warn("dispatch_remote_base_cleanup_failed", { host: resolvedHost, repo: resolvedRepo });
		releaseReservation();
	}
	if (!synced?.ok) {
		const syncError = synced?.error;
		taskDeps.log.warn("dispatch_remote_base_sync_failed", { host: resolvedHost, repo: spec.repo, error: syncError });
		return `시작 실패: ${syncError}`;
	}
	if (resolvedHost !== null && !started.startsWith("시작 실패:") && !started.startsWith("시작 거부:")) {
		cache.noteWorkerStarted(resolvedHost);
	}
	return redact(started) + (floored.note === undefined ? "" : `\n${floored.note}`) + gate.suffix;
}
