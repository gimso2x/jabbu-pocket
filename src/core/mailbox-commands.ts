import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { InboundRow } from "../store/db-rows";
import { helpCommandText } from "./command-help";
import { compactCommand } from "./mailbox-compaction-barrier";
import { pickOption } from "./mailbox-helpers";
import { resumePinKey } from "./mailbox-log-text";
import { healSessionFileFor, readQueuedModel, writeQueuedModel } from "./mailbox-model-hold";
import { restartCommand } from "./mailbox-restart";
import { UNCERTAIN_REASON_TEXT } from "./mailbox-sending";
import {
	clearPresetFailure,
	clearSessionCreateBudget,
	releaseSessionCreateBudgetForRetry,
} from "./mailbox-session-guard";
import { lateNewScope, newEpochKeeping } from "./mailbox-stop";
import { failureSign, isModelFailureSign, MAX_LISTED, type MailboxHost, minutes, preview } from "./mailbox-types";
import { presetCommand } from "./presets";
import { removedCommandText } from "./removed-commands";
import { pickResumeSession, recordResumeSnapshot } from "./resume-pick";
import { listSavedSessions } from "./sessions";
import { COMMAND_TEXT, type ParsedCommand, parseCommand } from "./types";

/** @public Answer text of a command; throws when omp refuses it (the caller turns that into a `[turn failed]` notice). */
export async function commandReply(
	host: MailboxHost,
	command: ParsedCommand,
	opRef: string,
	threadRef: string,
): Promise<string> {
	if (command.kind === "removed") return removedCommandText(command.name);
	const { kind, arg } = command;
	const busyText = `⏳ 작업 중에는 쓸 수 없습니다. 끝난 뒤 다시 보내거나 \`${COMMAND_TEXT.queue}\`로 확인하세요.`;
	switch (kind) {
		case "help":
			return helpCommandText();
		case "status":
			return await host.deps.statusProvider(host.deps.originKey);
		case "council":
			return (await host.deps.councilProvider?.(host.deps.originKey, threadRef, arg)) ?? "협의가 연결되지 않았습니다";
		case "repair":
			return (await host.deps.repairProvider?.(host.deps.originKey, threadRef, arg, opRef)) ?? "진단 미연결";
		case "secret":
			return (
				(await host.deps.secretProvider?.(host.deps.originKey, threadRef, arg)) ?? "비밀 입력이 연결되지 않았습니다"
			);
		case "preset":
			if (arg !== "" && host.turn()) return busyText;
			return await presetCommand(host, arg);
		case "queue":
			return await queueCommand(host, arg, opRef);
		case "followup":
			return `사용법: \`${COMMAND_TEXT.followup} <메시지>\` — 진행 중인 작업에 끼워 넣지 않고 끝난 뒤 다음 작업으로 보냅니다.`;
		case "model":
			return await modelCommand(host, arg, threadRef);
		case "compact":
			if (host.turn()) return busyText;
			return await compactCommand(host, arg, opRef, threadRef);
		case "resume":
			if (arg !== "" && host.turn()) return busyText;
			return await resumeCommand(host, arg, opRef, threadRef);
		case "new":
			throw new Error("unreachable: /new is handled by #newEpoch");
		case "stop":
			throw new Error("unreachable: stop is handled by #stopTurn");
		case "restart":
			return await restartCommand(host, threadRef);
	}
}

export async function modelCommand(host: MailboxHost, arg: string, threadRef: string): Promise<string> {
	const driver = host.driver() ?? (await host.ensureDriver(threadRef));
	const models = await driver.availableModels();
	if (arg === "") {
		// A wedged child must not turn a read-only listing into a `[turn failed]` notice: unknown model, list anyway.
		const state = await driver.state().catch(() => undefined);
		const pending = readQueuedModel(host.deps.store, host.deps.originKey)?.model;
		const listed = models
			.slice(0, MAX_LISTED)
			.map((model, i) => `${i + 1}. ${model}${model === state?.model ? " ◀" : ""}`);
		return [
			`현재 모델: ${state?.model ?? "(알 수 없음)"}`,
			...(pending === undefined ? [] : [`대기 중인 모델 변경: ${pending}`]),
			...listed,
			...(models.length > MAX_LISTED ? [`… 외 ${models.length - MAX_LISTED}개 (이름 일부로 지정)`] : []),
			`바꾸기: \`${COMMAND_TEXT.model} <번호|provider/id|이름 일부>\``,
		].join("\n");
	}
	const picked = pickOption(models, arg);
	if (picked === undefined) {
		const candidates = models.filter((model) => model.toLowerCase().includes(arg.toLowerCase())).slice(0, MAX_LISTED);
		const hint = candidates.length > 0 ? ["후보:", ...candidates] : [`\`${COMMAND_TEXT.model}\`로 목록을 보세요.`];
		return [`모델을 하나로 고를 수 없습니다: ${arg}`, ...hint].join("\n");
	}
	if (host.turn()) {
		// Not the pin yet: the pin is what the conversation runs on, and this model has not been taken by any child.
		writeQueuedModel(host.deps.store, host.deps.originKey, { model: picked, threadRef });
		host.deps.log.info("model_queued", { origin: host.deps.originKey, model: picked });
		return `🔀 작업이 끝나면 모델을 ${picked}(으)로 바꿉니다. 다음 작업부터 적용됩니다.`;
	}
	const applied = await driver.setModel(picked);
	host.noteModelApplied?.(applied);
	host.deps.store.setOriginSettings(host.deps.originKey, { model: applied });
	clearPresetFailure(host.deps.store, host.deps.originKey, "model");
	host.deps.log.info("model_set", { origin: host.deps.originKey, model: applied });
	if (waitingRows(host).length > 0 && host.quotaHoldReason() === undefined) host.requestRedrain();
	return `🔀 모델을 ${applied}(으)로 바꿨습니다. 이 대화방의 다음 작업부터 적용됩니다.`;
}

export async function resumeCommand(host: MailboxHost, arg: string, opRef: string, threadRef: string): Promise<string> {
	const { store, originKey, log } = host.deps;
	const sessions = listSavedSessions(dirname(host.deps.sessionDirFor(originKey, 1)));
	const driver = host.driver();
	// A wedged child must not turn the listing into a `[turn failed]` notice: the current session is just unknown.
	const current = driver ? (await driver.state().catch(() => undefined))?.sessionFile : undefined;
	// agy keeps its conversation in agy itself (a pointer file here), never an omp `.jsonl`: stale files are not resumable.
	const sessionDir = store.getOrigin(originKey)?.sessionDir;
	if (sessionDir !== undefined && existsSync(join(sessionDir, "agy-conversation.json")))
		return `agy 세션은 저장된 세션 목록·이어가기를 지원하지 않습니다. 새로 시작하려면 \`${COMMAND_TEXT.new}\`를 쓰세요.`;
	if (arg === "") {
		const listed = sessions.slice(0, 10);
		recordResumeSnapshot(originKey, listed);
		if (sessions.length === 0) return "저장된 세션이 없습니다.";
		const lines = listed.map((session, i) => {
			const when = new Date(session.modifiedAt).toISOString().slice(0, 16).replace("T", " ");
			return `${i + 1}. ${session.id.slice(0, 8)} · ${when}Z · ${session.preview || "(메시지 없음)"}${session.file === current ? " ◀ 현재" : ""}`;
		});
		return [...lines, `이어가기: \`${COMMAND_TEXT.resume} <번호|세션 ID 앞부분>\``].join("\n");
	}
	const picked = pickResumeSession(sessions, arg, originKey);
	if (!picked) return `세션을 찾지 못했습니다: ${arg} — \`${COMMAND_TEXT.resume}\`로 목록을 보세요.`;
	if (picked.file === current) return `이미 이 세션입니다: ${picked.id.slice(0, 8)}`;
	await host.stopDriver();
	clearSessionCreateBudget(store, originKey);
	host.resetCache();
	const target = { sessionDir: dirname(picked.file), sessionFile: picked.file };
	try {
		await host.ensureDriver(threadRef, target);
	} catch (error) {
		// A model that is gone is repaired in the picked file, once; the current session's file is not touched.
		if (!isModelFailureSign(failureSign(error))) throw error;
		const revive = { failure: failureSign(error) };
		if ((await healSessionFileFor(host.deps, threadRef, picked.file, revive)) === undefined) throw error;
		releaseSessionCreateBudgetForRetry(store, originKey);
		await host.ensureDriver(threadRef, target);
	}
	// Committed only now: a session omp cannot open leaves the conversation, its epoch and its waiting rows as they were.
	// What was sent after this command is meant for the picked session, like behind `!new`. Judged here, with no await
	// before the epoch change: opening the session takes seconds, and messages arrive meanwhile.
	const row = store.getInbound(opRef.slice(opRef.indexOf(":") + 1));
	const keep = row === undefined ? new Set<string>() : lateNewScope(host.deps, row, undefined).keep;
	newEpochKeeping(host.deps, target.sessionDir, opRef, keep, picked.file);
	if (keep.size > 0) host.requestRedrain();
	// The owner chose this session: its first model call runs in it, however long it rested (`rotateOnColdResume`).
	store.setCursor(resumePinKey(originKey), String(store.getOrigin(originKey)?.epoch));
	log.info("session_resumed", { origin: originKey, session: picked.id });
	return `▶️ 세션 ${picked.id.slice(0, 8)}을(를) 이어갑니다. ${picked.preview}`;
}

/** Waiting rows the queue list numbers: queued followups and plain messages a failed steer left pending. */
export function waitingRows(
	host: MailboxHost,
): Array<{ row: InboundRow; command: ParsedCommand | undefined; label: string }> {
	return host.deps.store
		.listInbound({ originKey: host.deps.originKey, state: "pending" })
		.filter((row) => !host.frozenHold(row))
		.map((row) => ({ row, command: parseCommand(row.textRef) }))
		.filter(({ command }) => command === undefined || command.kind === "followup")
		.map(({ row, command }) => ({ row, command, label: command ? "다음 작업" : "끼워넣기 대기" }));
}

/** Rows parked as `uncertain` (listed after the waiting ones, numbering continues). */
export function uncertainRows(host: MailboxHost): InboundRow[] {
	return host.deps.store.listInbound({ originKey: host.deps.originKey, state: "uncertain" });
}

export async function queueText(host: MailboxHost): Promise<string> {
	const { clock } = host.deps;
	const turn = host.turn();
	const lines: string[] = [];
	if (turn) lines.push(`▶ 진행 중 · ${minutes(clock.now() - turn.startedAt)} 경과`);
	else lines.push(host.driver() ? "▶ 진행 중인 작업 없음" : "▶ 진행 중인 작업 없음 · omp 프로세스 쉬는 중(세션 유지)");
	const pendingModel = readQueuedModel(host.deps.store, host.deps.originKey)?.model;
	if (pendingModel !== undefined) lines.push(`🔀 다음 작업 전 모델 변경 대기: ${pendingModel}`);
	const quotaHold = host.quotaHoldReason();
	if (quotaHold !== undefined) lines.push(`⏸ ${quotaHold}`);
	const waiting = waitingRows(host);
	waiting.forEach(({ row, command, label }, i) => {
		lines.push(`${i + 1}. [${label}] ${preview(command ? command.arg : row.textRef)}`);
	});
	if (waiting.length === 0) lines.push("대기열 비어 있음");
	if (waiting.length > 0) lines.push(`취소하기: \`${COMMAND_TEXT.queue} drop <번호>\``);
	const uncertain = uncertainRows(host);
	if (uncertain.length > 0) {
		lines.push("⚠ 전달 불확실 — 이미 처리됐을 수 있어 자동으로 다시 보내지 않습니다");
		uncertain.forEach((row, i) => {
			const reason = row.uncertainReason === null ? "" : `${UNCERTAIN_REASON_TEXT[row.uncertainReason]} · `;
			lines.push(`${waiting.length + i + 1}. [${reason}불확실] ${preview(row.textRef)}`);
		});
		lines.push(
			`다시 보내지 않고 닫기: \`${COMMAND_TEXT.queue} close <번호>\` · 한 번 다시 보내기: \`${COMMAND_TEXT.queue} retry <번호>\``,
		);
	}
	const driver = host.driver();
	// A wedged child must not turn a read-only queue read into a `[turn failed]` notice: the count is just unknown.
	const queued = turn && driver ? ((await driver.state().catch(() => undefined))?.queuedMessageCount ?? 0) : 0;
	if (queued > 0) lines.push(`omp 안에서 처리 대기 중인 끼워넣기 ${queued}건`);
	return lines.join("\n");
}

/** `/queue-jabbu`: lists queue or cancels/closes/retries one item; allowed while a turn runs. */
export async function queueCommand(host: MailboxHost, arg: string, opRef: string): Promise<string> {
	if (arg === "") return await queueText(host);
	const sub = /^(drop|close|retry)\s+(\S+)$/.exec(arg);
	if (sub === null)
		return `사용법: \`${COMMAND_TEXT.queue} drop <번호>\` — 대기 항목 하나를 취소합니다. 전달 불확실 항목은 \`close <번호>\`(다시 보내지 않고 닫기)나 \`retry <번호>\`(한 번 다시 보내기)를 쓰세요. \`${COMMAND_TEXT.queue}\`로 목록을 보세요.`;
	const [, verb = "", number = ""] = sub;
	const waiting = waitingRows(host);
	const index = /^\d+$/.test(number) ? Number(number) - 1 : -1;
	if (verb === "close" || verb === "retry") return resolveUncertain(host, verb, number, index - waiting.length, opRef);
	const picked = waiting[index];
	if (picked === undefined) {
		if (uncertainRows(host)[index - waiting.length] !== undefined)
			return `${number}번은 전달 불확실 항목입니다. \`${COMMAND_TEXT.queue} close ${number}\`(다시 보내지 않고 닫기)나 \`${COMMAND_TEXT.queue} retry ${number}\`(한 번 다시 보내기)를 쓰세요.`;
		return `대기 ${number}번이 없습니다. \`${COMMAND_TEXT.queue}\`로 목록을 보세요.`;
	}
	// Linked to this command's op like #newEpoch does: the command's delivery also finishes the dropped thread's ⏳ status message (as 🚫 취소됨), and the row is never dispatched afterwards.
	host.deps.store.discard(picked.row.platformMessageId, opRef);
	host.deps.log.info("queue_dropped", {
		origin: host.deps.originKey,
		id: picked.row.platformMessageId,
		number: Number(number),
	});
	return `🚫 대기 ${number}번을 취소했습니다: [${picked.label}] ${preview(picked.command ? picked.command.arg : picked.row.textRef)}`;
}

/** `close <번호>` discards an uncertain row; `retry <번호>` re-queues it. `slot` indexes `uncertainRows`. */
export function resolveUncertain(
	host: MailboxHost,
	verb: "close" | "retry",
	number: string,
	slot: number,
	opRef: string,
): string {
	const { store, originKey, log } = host.deps;
	const picked = slot >= 0 ? uncertainRows(host)[slot] : undefined;
	if (picked === undefined) return `전달 불확실 ${number}번이 없습니다. \`${COMMAND_TEXT.queue}\`로 목록을 보세요.`;
	const shown = preview(picked.textRef);
	if (verb === "close") {
		// Linked to this command's op like `drop`, so the thread's ⏳ status message ends as 🚫.
		store.discard(picked.platformMessageId, opRef);
		log.info("queue_uncertain_closed", { origin: originKey, id: picked.platformMessageId, number: Number(number) });
		return `🚫 전달 불확실 ${number}번을 다시 보내지 않고 닫았습니다: ${shown}`;
	}
	// The exemption first: a row that is pending without it could be cancelled by the `!stop` it was retried after.
	host.exemptFromCancel(picked.platformMessageId, opRef.slice(opRef.indexOf(":") + 1));
	store.retryUncertain(picked.platformMessageId);
	host.requestRedrain();
	log.info("queue_uncertain_retried", { origin: originKey, id: picked.platformMessageId, number: Number(number) });
	return `🔁 전달 불확실 ${number}번을 다시 보냅니다: ${shown}\n이미 처리됐다면 답이 두 번 나올 수 있습니다.`;
}
