import { discordThreadHref } from "../channel/discord-ids";
import { APPROVAL_OUTCOMES } from "../core/approval-outcomes";
import { laneLandBadge } from "./channel-meta";
import type { MonitorDetailRun, MonitorProcedure } from "./monitor-detail";
import { monitorModelDetail } from "./monitor-model";
import { renderHistory } from "./openboard-history";
import type { DashboardSnapshot } from "./snapshot";
import { alertText, esc, JOB_LABELS, MONITOR_STAGES, monitorTook, openTurnsText, TURN_LABELS } from "./text";
import { renderApprovalCards, renderDiffNav } from "./ux-renderers";

export { discordThreadHref };

/** `방금` / `N분 전` / `N시간 전` / `N일 전` for the time since `at` (ms), never negative. Self-contained (shipped to the page). */
export function relativeTime(now: number, at: number): string {
	const minutes = Math.floor(Math.max(0, now - at) / 60_000);
	return minutes < 1
		? "방금"
		: minutes < 60
			? `${minutes}분 전`
			: minutes < 1440
				? `${Math.floor(minutes / 60)}시간 전`
				: `${Math.floor(minutes / 1440)}일 전`;
}

/**
 * The detail panel of a row of the other views (`?view=<view>&item=<id>`): every field the snapshot has for it, no
 * more. An id not in the snapshot gets the "지금 목록에 없는 항목" notice. A monitor's panel ends in `monitorBody`
 * ({@link renderMonitorDetail}), a loading line until then. Self-contained (shipped to the page).
 */
export function renderItemDetail(s: DashboardSnapshot, view: string, id: string, monitorBody?: string): string {
	const at = (iso: string | null | undefined): string => (iso ? esc(iso.slice(0, 16).replace("T", " ")) : "-");
	const dur = (ms: number | null): string => {
		if (ms === null) return "-";
		const minutes = Math.floor(ms / 60_000);
		if (minutes < 1) return `${Math.max(0, Math.floor(ms / 1000))}초`;
		return minutes < 60 ? `${minutes}분` : `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
	};
	const LABELS: Record<string, string> = {
		turns: "턴",
		lanes: "레인",
		approvals: "승인 대기",
		monitors: "모니터",
		alerts: "알림",
	};
	const show = (title: string, rows: Array<[string, string]>): string =>
		`<p class="eyebrow">${esc(LABELS[view] ?? view)}</p><h2 class="detail-title" id="detail-title" tabindex="-1">${esc(
			title,
		)}</h2><dl class="facts">${rows.map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value}</dd>`).join("")}</dl>`;
	// 터미널에서 보기: commands to paste on a phone, so no quotes or backticks — a word that would need them (a path with
	// a space, an odd origin key) drops the command rather than show one that breaks. Shown only; nothing runs here.
	const SHELL_WORD = /^[A-Za-z0-9._/:@=+,-]+$/;
	const terminal = (args: string[][]): string => {
		const cli = s.jabbuCli;
		if (cli === undefined) return "";
		const commands = args
			.map((words) => [...cli, ...words])
			.filter((words) => words.every((word) => SHELL_WORD.test(word)))
			.map((words) => words.join(" "));
		if (commands.length === 0) return "";
		return `<details class="detail-terminal"><summary>터미널에서 보기</summary><p class="note-sub">복사해 터미널에 붙여 넣으세요. 현황판은 실행하지 않아요.</p>${commands
			.map(
				(command) =>
					`<div class="terminal-cmd"><code>${esc(command)}</code><button type="button" class="copy-btn" data-copy="${esc(
						command,
					)}" data-copy-label="명령" aria-label="명령 복사">복사</button></div>`,
			)
			.join("")}</details>`;
	};
	const laneCommands = (name: string): string[][] => [
		["lanes", "watch", name],
		["lanes", "attach", name],
	];
	if (view === "turns" && s.jobs.ok) {
		const job = s.jobs.items.find((item) => `job:${item.name}` === id);
		if (job) {
			const [word] = JOB_LABELS[job.health === "ok" ? (job.state ?? "running") : job.health];
			const progressBlock =
				job.progressLines === undefined
					? ""
					: job.progressLines.length === 0
						? '<h3 class="h2">진행 기록</h3><p class="note">진행 기록이 비어 있어요</p>'
						: `<h3 class="h2">진행 기록 (최근 ${job.progressLines.length}줄)</h3><pre class="mon-text">${esc(
								job.progressLines.join("\n"),
							)}</pre>`;
			return `${show(job.title, [
				["상태", `${esc(word)} · ${esc(job.state ?? "-")}`],
				[
					"진행",
					job.done === undefined || job.total === undefined
						? "-"
						: esc(
								`${job.done}/${job.total}${job.unit ? ` ${job.unit}` : ""}${job.percent === undefined ? "" : ` (${job.percent}%)`}`,
							),
				],
				["시작", at(job.startedAt)],
				["마지막 갱신", at(job.updatedAt)],
				["갱신 경과", dur(job.ageMs)],
				["pid", job.pid === undefined ? "-" : `<code>${esc(job.pid)}</code>`],
				["스레드", esc(job.thread ?? "-")],
				["로그", job.log === undefined ? "-" : `<code>${esc(job.log)}</code>`],
				["진행 파일", job.progress === undefined ? "-" : `<code>${esc(job.progress)}</code>`],
				["작업 디렉터리", job.cwd === undefined ? "-" : `<code>${esc(job.cwd)}</code>`],
				["설명", esc(job.detail ?? "-")],
				["파일", `<code>jobs/${esc(job.name)}.json</code>`],
			])}${progressBlock}`;
		}
	}
	if (view === "turns" && s.turns.ok) {
		// A conversation by its origin key; an inbound id (the old one-turn address) finds the conversation it is in.
		const thread = /^\d+$/.test(id)
			? s.turns.threads.find((item) => item.recent.some((turn) => String(turn.inboundId) === id))
			: s.turns.threads.find((item) => item.originKey === id);
		if (thread) {
			const latest = thread.latest;
			const recent = thread.recent
				.map(
					(turn) =>
						`<li><button type="button" class="turn-recent-item" ${thread.install === undefined ? `data-trace-turn="${esc(turn.inboundId)}"` : "disabled"}><span class="mono">${at(
							turn.createdAt,
						)}</span><span class="badge">${esc(turn.state)}</span><span class="turn-recent-text">${esc(
							turn.preview ?? "-",
						)}</span></button></li>`,
				)
				.join("");
			const model = thread.model;
			const modelName = model === undefined ? "" : model.model.slice(model.model.lastIndexOf("/") + 1);
			const lane = s.lanes.ok ? s.lanes.items.find((item) => item.originKey === thread.originKey) : undefined;
			const cmd = terminal(
				lane
					? lane.install
						? []
						: laneCommands(lane.name)
					: thread.install
						? []
						: [["lanes", "watch", thread.originKey]],
			);
			return `${show(thread.title, [
				["상태", esc(latest.state)],
				...(model === undefined
					? []
					: ([
							[
								"모델",
								`<span class="badge model-chip${model.fallback ? " is-warning" : ""}" title="${esc(model.model)}">${
									model.fallback ? "폴백 · " : ""
								}${esc(model.thinking === null ? modelName : `${modelName} · ${model.thinking}`)}</span>`,
							],
						] as Array<[string, string]>)),
				["종류", esc(TURN_LABELS.kind[thread.kind])],
				["대기 이유", latest.waitReason === null ? "-" : esc(TURN_LABELS.wait[latest.waitReason])],
				["요청", latest.preview === null ? "-" : esc(latest.preview)],
				["시작", at(latest.createdAt)],
				["경과", dur(latest.ageMs)],
				["마지막 이벤트 경과", dur(latest.silentMs)],
				["스레드", esc(thread.threadRef ?? "-")],
				["수신 ID", esc(latest.inboundId)],
				["턴", esc(`${thread.turnCount}${thread.openCount > 0 ? ` · ${openTurnsText(thread)}` : ""}`)],
				["대화", `<code>${esc(thread.originKey)}</code>`],
			])}${cmd}<h3 class="h2">최근 턴</h3><ol class="turn-recent" aria-label="최근 턴 (누르면 트레이스)">${recent}</ol>`;
		}
	}
	if (view === "lanes" && s.lanes.ok) {
		const lane = s.lanes.items.find((item) => item.name === id);
		if (lane) {
			const ls: Record<string, string> = {
				working: "진행 중",
				done: "완료",
				"done-claimed": "완료 보고",
				"not-done": "미완료",
				paused: "멈춤",
				closed: "닫힘",
			};
			const rows: Array<[string, string]> = [
				...(lane.install ? ([["봇", esc(lane.install)]] as [string, string][]) : []),
				["이름", esc(lane.name)],
				["상태", esc(ls[lane.status] ?? lane.status)],
				...(lane.landState
					? ([["머지 상태", esc(laneLandBadge(lane.landState)?.[0] ?? lane.landState)]] as [string, string][])
					: []),
				["cwd", `<code>${esc(lane.cwd)}</code>`],
				["갱신", at(lane.updatedAt)],
			];
			const pr = lane.prUrl
				? `<a class="button" href="${esc(lane.prUrl)}" target="_blank" rel="noopener noreferrer">PR 열기</a>`
				: "";
			const conv =
				s.turns.ok && s.turns.threads.some((t) => t.originKey === lane.originKey)
					? `<a class="button is-ghost" href="?view=turns&amp;item=${esc(encodeURIComponent(lane.originKey))}">이 레인의 대화 보기</a>`
					: "";
			const acts = pr || conv ? `<div class="detail-actions">${pr}${conv}</div>` : "";
			return `${show(lane.title, rows)}${acts}${renderHistory(lane)}${lane.install === undefined ? terminal(laneCommands(lane.name)) : ""}`;
		}
	}
	if (view === "approvals" && s.approvals.ok) {
		// A pending one, else a settled one of 최근 결정: the same panel with the outcome in place of the countdown.
		const item =
			s.approvals.items.find((approval) => approval.approvalId === id) ??
			s.approvals.recent.find((approval) => approval.approvalId === id);
		if (item) {
			const facts: Array<[string, string]> = [];
			if ("status" in item) {
				const word = (APPROVAL_OUTCOMES[item.status] ?? [item.status])[0];
				facts.push(
					["결과", `${esc(word)}${item.tookMs === null ? "" : ` · 요청 ${esc(monitorTook(item.tookMs))} 뒤`}`],
					["요청", at(item.createdAt)],
					["결정", at(item.decidedAt)],
				);
			} else {
				facts.push(
					// Rounded up like the list badge (`N분 남음`), so both read the same minute.
					["남은 시간", item.remainingMs <= 0 ? "만료 처리 중" : `${Math.ceil(item.remainingMs / 60_000)}분`],
					["요청", at(item.createdAt)],
					["만료", at(item.expiresAt)],
				);
			}
			facts.push(["요청한 곳", esc(item.originLabel ?? "-")]);
			// A Discord card has no stored permalink: open the asking thread instead.
			const originUrl =
				item.originUrl ?? (discordThreadHref(s.discordGuild, item.originKey, item.originThreadRef) || null);
			const links = [
				item.cardUrl === null
					? ""
					: `<a class="button" href="${esc(item.cardUrl)}" target="_blank" rel="noopener noreferrer">카드 열기</a>`,
				originUrl === null
					? ""
					: `<a class="button is-ghost" href="${esc(originUrl)}" target="_blank" rel="noopener noreferrer">요청 스레드 열기</a>`,
			].join("");
			return `<p class="eyebrow">${"status" in item ? "승인 결정" : esc(LABELS[view])}</p><h2 class="detail-title" id="detail-title" tabindex="-1">${esc(
				item.title,
			)}</h2>${item.summary.trim() === item.title ? "" : `<p class="lead detail-summary">${esc(item.summary)}</p>`}${
				item.detail === null ? '<p class="lead">세부 내용 없음(요약만 받은 요청)</p>' : ""
			}${renderApprovalCards(item.detail)}<dl class="facts">${facts.map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value}</dd>`).join("")}</dl>${
				links !== ""
					? `<div class="detail-actions">${links}</div>`
					: "status" in item
						? ""
						: `<p class="lead">${
								item.originKey?.startsWith("discord/") ? "디스코드" : "채팅"
							}의 승인 메시지에서 승인하거나 거절해요.</p>`
			}<details class="detail-internal"><summary>내부 정보</summary><dl class="facts"><dt>승인 ID</dt><dd><code>${esc(
				item.approvalId,
			)}</code></dd><dt>대화</dt><dd><code>${esc(item.originKey ?? "-")}</code></dd></dl></details>`;
		}
	}
	if (view === "monitors" && s.monitors.ok) {
		// By id; a link from before ids (`item=<name>`) opens the same panel.
		const monitor = s.monitors.items.find((item) => item.id === id || item.name === id);
		if (monitor) {
			const sends = [
				monitor.destination,
				...(monitor.copyTo === null ? [] : [`사본 ${monitor.copyTo}`]),
				monitor.deliver === "verbatim" ? "원문 그대로" : "에이전트 응답",
			];
			// Snapshot facts now; the rest once the page has read `api/monitor/detail`.
			return `${show(monitor.name, [
				["일정", `${esc(monitor.schedule)}${monitor.cron === null ? "" : ` <code>${esc(monitor.cron)}</code>`}`],
				["다음 실행", at(monitor.nextFireAt)],
				["겹침 정책", monitor.overlap === "skip" ? "건너뜀" : "순차 대기"],
				["보내는 곳", esc(sends.join(" · "))],
				["모델", esc(monitorModelDetail(monitor))],
				[
					"상태",
					esc(
						[
							...(monitor.running ? ["실행 중"] : []),
							...(monitor.failStreak > 0 ? [`연속 실패 ${monitor.failStreak}회`] : []),
							monitor.openIncidents > 0 ? `열린 인시던트 ${monitor.openIncidents}` : "열린 인시던트 없음",
						].join(" · "),
					),
				],
				[
					`최근 ${monitor.stats.days}일`,
					esc(
						[
							`전달 ${monitor.stats.delivered}`,
							`보고 없음 ${monitor.stats.quiet}`,
							`실패 ${monitor.stats.failed}`,
							...(monitor.stats.skipped > 0 ? [`건너뜀 ${monitor.stats.skipped}`] : []),
							...(monitor.stats.medianMs === null ? [] : [`정기 실행 중앙값 ${monitorTook(monitor.stats.medianMs)}`]),
						].join(" · "),
					),
				],
			])}${
				// The monitor's own conversation, while the turn board still lists it.
				monitor.originKey !== null &&
				s.turns.ok &&
				s.turns.threads.some((thread) => thread.originKey === monitor.originKey)
					? `<div class="detail-actions"><a class="button is-ghost" href="?view=turns&amp;item=${esc(
							encodeURIComponent(monitor.originKey),
						)}">이 모니터의 대화 보기</a></div>`
					: ""
			}<div class="mon-detail">${
				monitorBody ??
				'<div class="skeleton" role="status"><p class="note-sub">하는 일과 최근 실행을 불러오는 중…</p><div class="skeleton-bar is-w70"></div><div class="skeleton-bar is-w90"></div><div class="skeleton-bar is-w50"></div></div>'
			}</div>`;
		}
	}
	if (view === "alerts" && s.alerts.ok) {
		const alert = s.alerts.items.find(
			(item) =>
				String(item.incidentId) === id || (item.install !== undefined && `${item.install}:${item.incidentId}` === id),
		);
		if (alert) {
			const text = alertText(alert.scope);
			const gate =
				alert.install !== undefined || text.gate === undefined || !s.gates.ok
					? undefined
					: s.gates.items.find((g) => g.name === text.gate);
			const state =
				alert.gateState === "open"
					? "지금 열림"
					: alert.gateState === "closed"
						? "지금은 닫힘 · 기록만 남음"
						: alert.gateState === "unknown"
							? "상태 모름"
							: "기록만 남음";
			const rows: Array<[string, string]> = [
				...(alert.install === undefined ? [] : [["봇", esc(alert.install)] as [string, string]]),
				["상태", `${esc(state)} · 기록 ${esc(alert.status)}`],
				["할 일", esc(text.todo).replace(/`([^`]+)`/g, "<code>$1</code>")],
				["범위", `<code>${esc(alert.scope)}</code>`],
				[
					"서명",
					`<code>${esc(alert.signature)}</code><button type="button" class="copy-btn" data-copy="${esc(
						alert.signature,
					)}" data-copy-label="서명" aria-label="서명 복사">복사</button>`,
				],
				["인시던트", `<code>${esc(alert.incidentId)}</code>`],
				["횟수", `${alert.count}회`],
				["처음", at(alert.firstAt)],
				["마지막", at(alert.lastAt)],
			];
			if (text.gate !== undefined) {
				rows.push(["게이트 상세", gate === undefined ? "-" : `<code>${esc(gate.detail)}</code>`]);
			}
			return show(text.title, rows);
		}
	}
	return `<p class="eyebrow">${esc(LABELS[view] ?? "항목")}</p><h2 class="detail-title" id="detail-title" tabindex="-1">지금 목록에 없는 항목이에요</h2><p class="lead">처리됐거나 닫혀서 목록에서 빠졌어요. 왼쪽 목록에서 다시 골라 주세요.</p>`;
}

/**
 * A monitor's `api/monitor/detail` answer as its panel's end: 하는 일, procedure files, 최근 실행; all text escaped.
 * Self-contained apart from `MONITOR_STAGES`/`monitorTook` (shipped to the page).
 */
export function renderMonitorDetail(body: unknown): string {
	const answer = (body ?? {}) as {
		instruction?: string;
		procedures?: MonitorProcedure[];
		runs?: MonitorDetailRun[];
		error?: string;
	};
	if (typeof answer.instruction !== "string") {
		return `<p class="note">하는 일과 최근 실행을 읽지 못했어요 (${esc(answer.error ?? "알 수 없는 응답")})</p>`;
	}
	const at = (iso: string): string => esc(iso.slice(5, 16).replace("T", " "));
	const files = (Array.isArray(answer.procedures) ? answer.procedures : [])
		.map(
			(file) =>
				`<h3 class="h2">절차 파일 <code>${esc(file.name)}</code></h3>${
					"text" in file
						? `<pre class="mon-text">${esc(file.text)}</pre>${file.truncated ? '<p class="note-sub">앞 2000자만 보여요.</p>' : ""}`
						: '<p class="note">지금 읽을 수 없어요.</p>'
				}`,
		)
		.join("");
	const runs = (Array.isArray(answer.runs) ? answer.runs : []).map((run) => {
		const [word, tone] = MONITOR_STAGES[run.stage] ?? [run.stage || "?", ""];
		const took =
			run.durationMs === null ? "진행 중" : `${run.attempts > 0 ? "지연 포함 " : ""}${monitorTook(run.durationMs)}`;
		const notes = [
			...(run.manual ? ["수동"] : []),
			...(run.attempts > 0 ? [`재시도 ${run.attempts}회`] : []),
			...(run.error ? [run.error] : []),
		];
		return `<tr><td class="num">${at(run.slotAt)}</td><td><span class="mon-dot ${tone}${
			run.manual ? " is-manual" : ""
		}" aria-hidden="true"></span> ${esc(word)}</td><td>${esc(took)}</td><td>${
			notes.length === 0 ? "-" : esc(notes.join(" · "))
		}</td></tr>`;
	});
	return `<h3 class="h2">하는 일</h3><pre class="mon-text" data-block="instruction">${esc(
		answer.instruction,
	)}</pre>${files}<h3 class="h2">최근 실행</h3>${
		runs.length === 0
			? '<p class="note">실행 기록이 아직 없어요.</p>'
			: `<table class="mon-runs"><thead><tr><th scope="col">예정 시각</th><th scope="col">결과</th><th scope="col">소요 시간</th><th scope="col">비고</th></tr></thead><tbody>${runs.join(
					"",
				)}</tbody></table>`
	}`;
}

/**
 * A lane's change (`api/diff` answer) as the detail panel: a title, the totals and one folded block per
 * file (+/- counts in the summary, hunks inside, added/removed lines coloured). `body` undefined = still being read.
 * All text escaped; self-contained (shipped to the page).
 */
export function renderDiffDetail(subject: string, body?: unknown): string {
	const head = `<p class="eyebrow">변경 보기</p><h2 class="detail-title" id="detail-title" tabindex="-1">${esc(subject)}</h2>`;
	if (body === undefined) return `${head}<p class="note">변경 내용을 불러오는 중이에요…</p>`;
	const answer = body as {
		sha?: string;
		base?: string;
		files?: { path: string; added: number; deleted: number; binary: boolean; hunks: string }[];
		truncated?: boolean;
		error?: string;
	};
	if (!Array.isArray(answer.files))
		return `${head}<p class="note">변경 내용을 읽지 못했어요 (${esc(answer.error ?? "알 수 없는 응답")})</p>`;
	const added = answer.files.reduce((sum, file) => sum + file.added, 0);
	const deleted = answer.files.reduce((sum, file) => sum + file.deleted, 0);
	const lines = (hunks: string): string =>
		hunks
			.split("\n")
			.map((line) => {
				const tone = line.startsWith("@@") ? "dh" : line.startsWith("+") ? "da" : line.startsWith("-") ? "dd" : "";
				return `<span class="${tone}">${esc(line)}</span>`;
			})
			.join("");
	const files = answer.files.map(
		(file, i) =>
			`<details class="diff-file" id="diff-f-${i}"><summary><span class="diff-path">${esc(file.path)}</span> <span class="diff-add">+${esc(file.added)}</span> <span class="diff-del">−${esc(file.deleted)}</span>${
				file.binary ? " 바이너리" : ""
			}</summary>${file.binary ? "" : `<pre class="diff-code">${lines(file.hunks)}</pre>`}</details>`,
	);
	return `${head}<p class="lead">파일 ${answer.files.length}개 · +${added} −${deleted} · ${esc(String(answer.base ?? "").slice(0, 12))} → ${esc(
		String(answer.sha ?? "").slice(0, 12),
	)}</p>${answer.truncated ? '<p class="note">변경 분량이 커서 일부를 생략했어요.</p>' : ""}${renderDiffNav(answer.files)}${files.join("")}`;
}

/**
 * The detail panel's tab buttons: a conversation's 개요/대화/트레이스 (turn board, 트레이스 with `withTrace`), or a background job's 개요/트레이스. Self-contained (shipped to the page).
 */
export function renderDetailTabs(mode: "thread" | "job", selected: string, withTrace = false): string {
	const tabs =
		mode === "thread"
			? [
					["head", "개요", "detail-head"],
					["conv", "대화", "detail-conv"],
					...(withTrace ? [["trace", "트레이스", "detail-trace"]] : []),
				]
			: [
					["head", "개요", "detail-head"],
					["trace", "트레이스", "detail-trace"],
				];
	return tabs
		.map(
			([id, label, panel]) =>
				`<button id="tab-${id}" class="tab" type="button" role="tab" data-tab="${id}" aria-controls="${panel}" aria-selected="${id === selected}">${label}</button>`,
		)
		.join("");
}

/**
 * A conversation answer (`{ turns, cursor }`) as turn cards, oldest first, with "이전 대화 더 보기" when
 * a page before them exists. Message text goes through `md` (the page passes {@link renderMarkdown}); every other
 * string is escaped. Self-contained (shipped to the page).
 */
export function renderConversation(body: unknown, agent: string, md: (text: string) => string, now: number): string {
	const answer = (body ?? {}) as { turns?: unknown; cursor?: unknown };
	if (!Array.isArray(answer.turns)) return '<p class="block-note">대화를 읽지 못했어요</p>';
	const more =
		typeof answer.cursor === "string"
			? `<button class="more" type="button" data-before="${esc(answer.cursor)}">이전 대화 더 보기</button>`
			: "";
	if (answer.turns.length === 0) return `<h3 class="h2">대화</h3>${more}<p class="block-note">아직 대화가 없어요</p>`;
	const OUTPUT_CHARS = 4000;
	const fold = (title: string, inner: string, cls = ""): string =>
		`<details class="fold${cls ? ` ${cls}` : ""}"><summary>${title}</summary>${inner}</details>`;
	const part = (p: Record<string, unknown> | null): string => {
		const text = typeof p?.text === "string" ? p.text : "";
		switch (p?.kind) {
			case "text":
				return `<div class="md">${md(text)}</div>`;
			case "thinking":
				return fold("생각", `<div class="md">${md(text)}</div>`);
			case "compact":
				return fold("이전 대화 요약", `<div class="md">${md(text)}</div>`);
			case "tool": {
				const output = typeof p.output === "string" ? p.output : "";
				// A cut inside a surrogate pair drops the orphaned high half, so the omitted count is taken from what is shown.
				const shown = output.slice(0, OUTPUT_CHARS).replace(/[\uD800-\uDBFF]$/, "");
				const cut =
					output.length > OUTPUT_CHARS ? `<p class="turn-note">… ${output.length - shown.length}자 생략</p>` : "";
				// `running`: a call with no result yet (omp sessions).
				const running = p.running === true;
				return fold(
					`<code class="mono"><b>${esc(p.name)}</b></code> <span>${esc(p.summary)}</span>${
						running
							? ' <span class="badge is-info">진행 중</span>'
							: p.error
								? ' <span class="badge is-danger">실패</span>'
								: ' <span class="badge is-success">완료</span>'
					}`,
					output === ""
						? `<p class="turn-note">${running ? "결과를 기다리는 중" : "출력 없음"}</p>`
						: `<pre class="md-code"><code>${esc(shown)}</code></pre>${cut}`,
					"tool-call",
				);
			}
			case "image":
				return '<p class="turn-note">이미지</p>';
			case "notice":
				return `<p class="turn-note">${esc(text)}</p>`;
			case "skill":
				return `<p class="turn-note">스킬 ${esc((p.skill as { name?: unknown } | undefined)?.name)}</p>`;
			case "task_result":
				return `<ul class="turn-tasks">${(Array.isArray(p.tasks) ? p.tasks : [])
					.map(
						(task: { title?: unknown; status?: unknown } | null) =>
							`<li>${esc(task?.title)} · ${esc(task?.status)}</li>`,
					)
					.join("")}</ul>`;
			default:
				return "";
		}
	};
	const turns = answer.turns.map((turn: { role?: unknown; ts?: unknown; parts?: unknown } | null) => {
		const user = turn?.role === "user";
		const at = typeof turn?.ts === "number" ? turn.ts : typeof turn?.ts === "string" ? Date.parse(turn.ts) : Number.NaN;
		const when = Number.isNaN(at) ? "" : relativeTime(now, at);
		const parts = (Array.isArray(turn?.parts) ? turn.parts : []).map(part).join("");
		return `<article class="turn${user ? " is-user" : ""}"><p class="turn-head"><b>${user ? "나" : esc(agent)}</b><span>${when}</span></p>${parts}</article>`;
	});
	return `<h3 class="h2">대화</h3>${more}${turns.join("")}`;
}

/**
 * The "생성 중" block under the conversation from a daemon `live` view: the text being written (through `md`), its
 * thinking (folded), tool calls being written, running tools with their output tail, and a retry line. `settling`:
 * the message ended and the block stays as "확정 중" until the conversation is read again; `error`: the daemon
 * cannot be asked; `fail`: that read failed; `elapsedMs`: time since the view arrived, added to tool ages. Empty when
 * there is nothing to show. Every string but the text and thinking is escaped. Self-contained (shipped to the page).
 */
export function renderLiveTurn(
	live: unknown,
	md: (text: string) => string,
	state: { settling?: boolean; error?: string; fail?: string; elapsedMs?: number },
): string {
	if (state.error === "daemon_unreachable") {
		return '<p class="turn-note live-down">데몬에 연결할 수 없어 실시간 내용을 못 받고 있어요</p>';
	}
	const view = (live ?? {}) as {
		text?: unknown;
		thinking?: unknown;
		toolCalls?: unknown;
		running?: unknown;
		done?: unknown;
		retry?: { attempt?: unknown; error?: unknown } | null;
	};
	const text = typeof view.text === "string" ? view.text : "";
	const thinking = typeof view.thinking === "string" ? view.thinking : "";
	const calls = Array.isArray(view.toolCalls) ? view.toolCalls : [];
	const running = Array.isArray(view.running) ? view.running : [];
	const done = Array.isArray(view.done) ? view.done : [];
	const retry = view.retry ?? undefined;
	if (text === "" && thinking === "" && calls.length === 0 && running.length === 0 && retry === undefined) return "";
	const extra = Math.max(0, state.elapsedMs ?? 0);
	const age = (ms: unknown, plus = extra): string => {
		const seconds = Math.floor(((typeof ms === "number" ? ms : 0) + plus) / 1000);
		return seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
	};
	const head = state.settling
		? '<span class="live-state">확정 중</span>'
		: '<span class="live-state"><span class="live-spin" aria-hidden="true"></span>생성 중</span>';
	const parts = [
		retry === undefined ? "" : `<p class="turn-note">재시도 ${esc(retry.attempt)}회 · ${esc(retry.error)}</p>`,
		thinking === ""
			? ""
			: `<details class="fold" data-fold="thinking"><summary>생각</summary><div class="md">${md(thinking)}</div></details>`,
		text === "" ? "" : `<div class="md">${md(text)}</div>`,
		...calls.map(
			(call: { name?: unknown; summary?: unknown } | null) =>
				`<p class="live-tool"><code class="mono"><b>${esc(call?.name)}</b></code> <span>${esc(call?.summary)}</span> <span class="badge">준비 중</span></p>`,
		),
		done.length === 0
			? ""
			: `<ol class="live-steps" aria-label="도구 단계">${[
					...done.map(
						(step: { name?: unknown; summary?: unknown; ms?: unknown; failed?: unknown } | null, i: number) =>
							`<li class="live-step is-${step?.failed === true ? "failed" : "done"}" data-step="${i}"><span class="step-mark" aria-hidden="true">${
								step?.failed === true
									? '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m5 5 6 6M11 5l-6 6"/></svg>'
									: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path class="step-tick" d="m4.5 8.4 2.2 2.2 4.8-5"/></svg>'
							}</span><code class="mono"><b>${esc(step?.name)}</b></code> <span class="step-sum">${esc(step?.summary)}</span><span class="step-time">${
								step?.failed === true ? "실패 · " : ""
							}${age(step?.ms, 0)}</span></li>`,
					),
					...running.map(
						(tool: { name?: unknown; summary?: unknown; ageMs?: unknown } | null) =>
							`<li class="live-step is-running"><span class="step-mark" aria-hidden="true"><span class="live-spin"></span></span><code class="mono"><b>${esc(tool?.name)}</b></code> <span class="step-sum is-shimmer">${esc(tool?.summary)}</span><span class="step-time">${age(tool?.ageMs)}</span></li>`,
					),
				].join("")}</ol>`,
		...(done.length > 0 ? [] : running).map(
			(tool: { name?: unknown; summary?: unknown; ageMs?: unknown; outputTail?: unknown } | null, i: number) =>
				`<details class="fold tool-call" data-fold="run-${i}" open><summary><code class="mono"><b>${esc(tool?.name)}</b></code> <span>${esc(tool?.summary)}</span> <span class="badge is-info">진행 중 · ${age(tool?.ageMs)}</span></summary>${
					typeof tool?.outputTail === "string" && tool.outputTail !== ""
						? `<pre class="md-code"><code>${esc(tool.outputTail)}</code></pre>`
						: '<p class="turn-note">출력을 기다리는 중</p>'
				}</details>`,
		),
		state.fail ? `<p class="turn-note">${esc(state.fail)}</p>` : "",
	];
	return `<article class="turn is-live${state.settling ? " is-settling" : ""}" aria-busy="${state.settling ? "false" : "true"}"><p class="turn-head"><b>omp</b>${head}</p>${parts.join("")}</article>`;
}
