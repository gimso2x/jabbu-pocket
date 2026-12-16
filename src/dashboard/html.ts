import { APPROVAL_OUTCOME_WORDS, APPROVAL_OUTCOMES } from "../core/approval-outcomes";
import { GATE_LIMITS, gateText } from "../ops/gate-text";
import { formatTypicalRange, typicalNote } from "../store/turn-duration";
import { appAssets, PAGE_CSS } from "./assets";
import type { BoardPanel } from "./board";
import { BOOT_CLIENT } from "./boot-client";
import {
	discordThreadHref,
	relativeTime,
	renderConversation,
	renderDetailHead,
	renderDetailTabs,
	renderDiffDetail,
	renderFlowChain,
	renderItemDetail,
	renderLiveTurn,
	renderMonitorDetail,
	renderPlan,
	renderTaskDetail,
	renderTaskFacts,
} from "./detail";
import { detailHeadOf } from "./detail-head";
import { hostChecksLevel, repoCountsText } from "./host-checks";
import * as hmv from "./host-metrics-view";
import {
	attentionGroup,
	byAttention,
	cardWithSay,
	entrySig,
	faviconHref,
	inboxAttention,
	inboxEntries,
	isStale,
	markSeen,
	pruneStore,
	readUnread,
	STALE_MS,
	seedStore,
	tabSignal,
	UNREAD_KEEP_MS,
	UNREAD_KEY,
	UNREAD_MAX,
	UNREAD_SNOOZE_MS,
	unreadIds,
	unreadReady,
} from "./inbox";
import * as lv from "./load-view";
import { renderDashboardMain } from "./main-view";
import { renderMarkdown } from "./markdown";
import { isMonitorTroubled, monitorHealthBadges, monitorModelDetail } from "./monitor-model";
import {
	expireStack,
	freshCards,
	freshSteps,
	pillMotion,
	pushStack,
	rollDiff,
	rollEffects,
	rollLabel,
	stackHtml,
} from "./motion";
import { OPENBOARD_CLIENT } from "./openboard-client";
import { renderHistory, STATUS_INFO } from "./openboard-history";
import * as ob from "./openboard-view";
import * as ops from "./ops-renderers";
import * as opsViews from "./ops-views";
import * as p0 from "./p0-renderers";
import type { DashboardSnapshot } from "./snapshot";
import {
	alertText,
	esc,
	JOB_LABELS,
	MONITOR_STAGES,
	monitorTook,
	openTurnsText,
	TURN_LABELS,
	TURN_STATE_LABELS,
} from "./text";
import { TRACE_CLIENT } from "./trace-client";
import { flowDoing, renderFlow, renderTrace } from "./trace-view";
import { cardSay, turnOf } from "./turn";
import { stripClientComments } from "./ux-client";
import {
	buildTraceRows,
	detailBarMeta,
	renderApprovalCards,
	renderDiffNav,
	renderFlowCards,
	renderNavExtras,
	renderStatusPop,
	renderSysStrip,
	renderTraceFilters,
	renderTraceInspector,
} from "./ux-renderers";

/**
 * Page script (served as `app-<hash>.js`): the renderers above as shipped source, then the page wiring — the 15-second snapshot refresh, the
 * board stream (`api/board/events`, only with a board), view switching (`?view=`), search and List sorting, theme
 * persistence, `Esc` dismissal, copy toast, and the detail panel (`?card=`, `?task=`, `?item=`; a card's conversation reads `api/pane/*`).
 */
export const SCRIPT = `${stripClientComments(
	`const GATE_LIMITS = ${JSON.stringify(GATE_LIMITS)}, TURN_LABELS = ${JSON.stringify(TURN_LABELS)}, TURN_STATE_LABELS = ${JSON.stringify(TURN_STATE_LABELS)}, JOB_LABELS = ${JSON.stringify(JOB_LABELS)}, MONITOR_STAGES = ${JSON.stringify(MONITOR_STAGES)}, APPROVAL_OUTCOMES = ${JSON.stringify(APPROVAL_OUTCOMES)}, APPROVAL_OUTCOME_WORDS = ${JSON.stringify(APPROVAL_OUTCOME_WORDS)};
const esc = ${esc.toString()};
const monitorTook = ${monitorTook.toString()};
const gateText = ${gateText.toString()};
const alertText = ${alertText.toString()};
const openTurnsText = ${openTurnsText.toString()};
const cardWithSay = ${cardWithSay.toString()};
const inboxEntries = ${inboxEntries.toString()};
const STALE_MS = ${STALE_MS};
const isStale = ${isStale.toString()};
const attentionGroup = ${attentionGroup.toString()};
const byAttention = ${byAttention.toString()};
const inboxAttention = ${inboxAttention.toString()};
const turnOf = ${turnOf.toString()};
const faviconHref = ${faviconHref.toString()};
const tabSignal = ${tabSignal.toString()};
const UNREAD_KEY = ${JSON.stringify(UNREAD_KEY)};
const UNREAD_KEEP_MS = ${JSON.stringify(UNREAD_KEEP_MS)};
const UNREAD_MAX = ${JSON.stringify(UNREAD_MAX)};
const UNREAD_SNOOZE_MS = ${JSON.stringify(UNREAD_SNOOZE_MS)};
const readUnread = ${readUnread.toString()};
const cardSay = ${cardSay.toString()};
const entrySig = ${entrySig.toString()};
const unreadIds = ${unreadIds.toString()};
const unreadReady = ${unreadReady.toString()};
const seedStore = ${seedStore.toString()};
const markSeen = ${markSeen.toString()};
const pruneStore = ${pruneStore.toString()};
const formatTypicalRange = ${formatTypicalRange.toString()};
const typicalNote = ${typicalNote.toString()};
const hostChecksLevel = ${hostChecksLevel.toString()}, repoCountsText = ${repoCountsText.toString()};
const usageLevel = ${lv.usageLevel.toString()}, resetIn = ${lv.resetIn.toString()}, limitGroup = ${lv.limitGroup.toString()}, limitRows = ${lv.limitRows.toString()}, limitName = ${lv.limitName.toString()}, worstLevel = ${lv.worstLevel.toString()}, monitorModelDetail = ${monitorModelDetail.toString()}, isMonitorTroubled = ${isMonitorTroubled.toString()}, monitorHealthBadges = ${monitorHealthBadges.toString()}, contextBar = ${lv.contextBar.toString()}, costCardBody = ${lv.costCardBody.toString()}, renderLimitsPop = ${lv.renderLimitsPop.toString()};
const renderStatusPop = ${renderStatusPop.toString()}, renderNavExtras = ${renderNavExtras.toString()}, renderFlowCards = ${renderFlowCards.toString()}, renderApprovalCards = ${renderApprovalCards.toString()}, buildTraceRows = ${buildTraceRows.toString()}, renderTraceFilters = ${renderTraceFilters.toString()}, renderTraceInspector = ${renderTraceInspector.toString()}, renderDiffNav = ${renderDiffNav.toString()}, renderSysStrip = ${renderSysStrip.toString()}, renderInboxMachines = ${ops.renderInboxMachines.toString()}, peerState = ${ops.peerState.toString()}, renderInboxBots = ${ops.renderInboxBots.toString()}, renderTurnBotFilters = ${ops.renderTurnBotFilters.toString()}, renderPeerBotsCard = ${ops.renderPeerBotsCard.toString()}, renderSystemMachines = ${ops.renderSystemMachines.toString()}, isChannelMainOrigin = ${ops.isChannelMainOrigin.toString()}, isLaneOriginKey = ${ops.isLaneOriginKey.toString()}, laneLandBadge = ${ops.laneLandBadge.toString()}, effectiveLaneColumn = ${ops.effectiveLaneColumn.toString()}, channelDisplayTitle = ${ops.channelDisplayTitle.toString()}, renderTurnsView = ${ops.renderTurnsView.toString()}, fmtContextRatio = ${p0.fmtContextRatio.toString()}, renderHostMetricsBody = ${hmv.renderHostMetricsBody.toString()}, renderHostMetricsCard = ${p0.renderHostMetricsCard.toString()}, renderDispatchPoolBody = ${p0.renderDispatchPoolBody.toString()}, renderDispatchPoolCard = ${p0.renderDispatchPoolCard.toString()}, renderLiveRail = ${p0.renderLiveRail.toString()}, renderQuotaGrid = ${p0.renderQuotaGrid.toString()}, renderQuotaSection = ${p0.renderQuotaSection.toString()}, renderQuotaSysCard = ${p0.renderQuotaSysCard.toString()}, renderActiveCards = ${p0.renderActiveCards.toString()}, renderActiveTurnsSection = ${p0.renderActiveTurnsSection.toString()}, p0 = { fmtContextRatio, renderActiveTurnsSection, renderDispatchPoolCard, renderHostMetricsCard, renderLiveRail, renderQuotaSection, renderQuotaSysCard }, renderInboxPulse = ${ops.renderInboxPulse.toString()}, renderHerdrAgentsBlock = ${opsViews.renderHerdrAgentsBlock.toString()}, renderHostChecksCard = ${opsViews.renderHostChecksCard.toString()};
const renderDashboardMain = ${renderDashboardMain.toString()};
const relativeTime = ${relativeTime.toString()};
const renderTaskFacts = ${renderTaskFacts.toString()}, renderFlowChain = ${renderFlowChain.toString()}, discordThreadHref = ${discordThreadHref.toString()};
const renderTaskDetail = ${renderTaskDetail.toString()}, renderDetailHead = ${renderDetailHead.toString()}, renderItemDetail = ${renderItemDetail.toString()};
const renderMonitorDetail = ${renderMonitorDetail.toString()}, renderDiffDetail = ${renderDiffDetail.toString()}, renderDetailTabs = ${renderDetailTabs.toString()};
const renderPlan = ${renderPlan.toString()}, renderConversation = ${renderConversation.toString()}, renderLiveTurn = ${renderLiveTurn.toString()};
const rollDiff = ${rollDiff.toString()}, rollEffects = ${rollEffects.toString()}, rollLabel = ${rollLabel.toString()};
const freshCards = ${freshCards.toString()}, pushStack = ${pushStack.toString()}, expireStack = ${expireStack.toString()}, stackHtml = ${stackHtml.toString()}, pillMotion = ${pillMotion.toString()}, freshSteps = ${freshSteps.toString()};
const renderMarkdown = ${renderMarkdown.toString()}, renderTrace = ${renderTrace.toString()};
const collectSpaces = ${ob.collectSpaces.toString()}, matchesSpace = ${ob.matchesSpace.toString()}, scopeSnapshot = ${ob.scopeSnapshot.toString()}, renderSpaceRail = ${ob.renderSpaceRail.toString()}, renderPinnedList = ${ob.renderPinnedList.toString()}, renderBoardToolbar = ${ob.renderBoardToolbar.toString()}, renderOpenboardNav = ${ob.renderOpenboardNav.toString()}, renderLanesKanban = ${ob.renderLanesKanban.toString()};
const STATUS_INFO = ${JSON.stringify(STATUS_INFO)}, renderHistory = ${renderHistory.toString()};`,
	true,
)}
const flowDoing = ${flowDoing.toString()};
const renderFlow = ${renderFlow.toString()};
${stripClientComments(TRACE_CLIENT, true)}
${stripClientComments(OPENBOARD_CLIENT, true)}
${stripClientComments(BOOT_CLIENT).replace(/^\t{2,}/gm, "")}`.replace(/<\/script/gi, "<\\/script");

export interface DashboardPageOptions {
	/** The agent board (config has `herdrBoard`); absent = no board stream, TASKs only in the inbox. */
	board?: BoardPanel | undefined;
	/** `?view=` of the request (unknown names fall back to the inbox with a notice). */
	view?: string;
	/** `?card=` of the request: the detail panel starts open on that card. */
	card?: string;
	/** `?task=` of the request: the detail panel starts open on that TASK. */
	task?: string;
	/** `?item=` of the request: the detail panel starts open on that row of the view. */
	item?: string;
	/** `?diff=` of the request (`lane:<name>` or `task:<id>`): the detail panel starts open on that change. */
	diff?: string;
	/** `?layout=` of the request (`list`: the turns view as a table). */
	layout?: string;
	/** `?stale=` of the request (`1`: the inbox and list show 방치 panes only). */
	stale?: string;
	/** `?q=` / `?sort=` / `?desc=` of the request: the search text, turns-list sort key and direction. */
	q?: string;
	sort?: string;
	desc?: string;
}

/** The whole page: first render on the server (readable without JavaScript), then the inline script. */
export function renderDashboardPage(snapshot: DashboardSnapshot, options: DashboardPageOptions = {}): string {
	const { board, view, card, task, item, diff, layout, stale, q, sort, desc } = options;
	const live = board?.ok === true ? board : undefined;
	const tasks = snapshot.tasks.ok ? snapshot.tasks.items : [];
	const open =
		card !== undefined
			? { kind: "card" as const, id: card }
			: task !== undefined
				? { kind: "task" as const, id: task }
				: item !== undefined
					? { kind: "item" as const, id: item }
					: diff !== undefined
						? { kind: "diff" as const, id: diff }
						: undefined;
	const { headHtml, cardChainHref } = detailHeadOf(snapshot, view, open, live, tasks);
	const LABELS: Record<string, string> = { card: "카드 상세", task: "TASK 상세", diff: "변경 보기" };
	const label = open === undefined ? "카드 상세" : (LABELS[open.kind] ?? "항목 상세");
	const turnsList = view === "turns" && layout === "list";
	const back =
		view !== undefined && /^(list|turns|flow|lanes|approvals|monitors|alerts|system)$/.test(view)
			? `?view=${view}${turnsList ? "&amp;layout=list" : ""}`
			: "./";
	// A turn-board conversation: tabs 개요/대화/트레이스, 대화 first; the old one-turn address opens on 트레이스. A job opens on 개요/트레이스.
	const jobDetail = open?.kind === "item" && view === "turns" && open.id.startsWith("job:");
	const thread = open?.kind === "item" && view === "turns" && !open.id.startsWith("job:");
	const oldTurn = thread && /^\d+$/.test(open.id);
	const found =
		thread && snapshot.turns.ok
			? oldTurn
				? snapshot.turns.threads.find((entry) => entry.recent.some((turn) => String(turn.inboundId) === open.id))
				: snapshot.turns.threads.find((entry) => entry.originKey === open.id)
			: undefined;
	const ownThread = thread && found?.install === undefined;
	const threadTab = oldTurn && ownThread ? "trace" : "conv";
	const tab = open?.kind === "card" || jobDetail ? "head" : thread ? threadTab : undefined;
	const { barTitle, discordHref } = detailBarMeta(
		snapshot,
		view,
		open,
		found,
		headHtml,
		discordThreadHref,
		cardChainHref,
	);
	const ui = {
		...(view === undefined ? {} : { view }),
		...(open === undefined ? {} : { selected: found?.originKey ?? open.id }),
		...(turnsList ? { layout: "list" } : {}),
		...(stale === "1" ? { stale: true } : {}),
		// The first paint already filters and sorts like the client would (`sort` is validated to a known key in
		// the route; the turns view would fall back to `state` anyway — see `TURN_SORTS` in channel-board.ts).
		...(q === undefined ? {} : { q }),
		...(sort === undefined ? {} : { sort }),
		...(desc === "1" ? { desc: true } : {}),
	};
	const signal = tabSignal(snapshot, board, false);
	return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${signal.title}</title>
<link rel="manifest" href="manifest.webmanifest" crossorigin="use-credentials">
<link rel="icon" id="favicon" href="${signal.favicon}">
<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">
<meta name="theme-color" content="#ECECE8" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0F100E" media="(prefers-color-scheme: dark)">
<link rel="stylesheet" href="${appAssets(SCRIPT, PAGE_CSS).css.name}">
</head>
<body${open === undefined ? "" : tab === "trace" ? ' class="detail-open detail-trace"' : ' class="detail-open"'}>
<div class="shell">
<div class="search"><input id="search" type="search" placeholder="제목·TASK·머신 검색" aria-label="제목·TASK ID·머신 검색" autocomplete="off"></div>
<div id="main" data-board="${board === undefined ? "0" : "1"}">
${renderDashboardMain(snapshot, board, undefined, ui)}
</div>
${open === undefined ? `<aside id="detail" class="detail" aria-label="${label}" hidden>` : `<aside id="detail" class="detail is-open" aria-label="${label}">`}
<div class="detail-bar"><span id="detail-bar-title" class="detail-bar-title"${
		tab === undefined || tab === "head" || barTitle === "" ? " hidden" : ""
	}>${barTitle}</span><a id="detail-discord" class="button is-ghost detail-reply" href="${discordHref}"${
		discordHref === "" ? " hidden" : ' target="_blank" rel="noopener noreferrer"'
	}>${found !== undefined ? "디스코드에서 답하기" : "디스코드에서 보기"}</a><button type="button" class="pin-btn" data-pin-toggle aria-pressed="false" aria-label="고정" hidden>고정</button><a class="detail-close" href="${back}" data-close>닫기 <kbd>Esc</kbd></a></div>
<div id="detail-tabs" class="tabs" role="tablist" aria-label="상세 보기"${tab === undefined ? " hidden" : ""}>${renderDetailTabs(
		thread ? "thread" : jobDetail ? "job" : "card",
		tab ?? "head",
		ownThread || (open?.kind === "card" && live?.cards.some((c) => c.key === open.id && c.local && c.agent === "omp")),
	)}</div>
<div id="detail-head" role="tabpanel" aria-labelledby="tab-head"${tab === undefined || tab === "head" ? "" : " hidden"}>${headHtml}</div>
<section id="detail-plan" role="tabpanel" aria-labelledby="tab-plan" hidden></section>
<section id="detail-conv" role="tabpanel" aria-labelledby="tab-conv"${tab === "conv" ? "" : " hidden"}></section>
<section id="detail-trace" role="tabpanel" aria-labelledby="tab-trace" aria-label="턴 트레이스" hidden></section>
</aside>
</div>
<div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
<div id="event-stack" class="event-stack" hidden><p id="es-say" class="es-say" aria-live="polite"></p><div id="es-body"></div></div>
<p id="stale" class="stale" role="status" hidden></p>
${board === undefined ? "" : `<script type="application/json" id="board-data">${JSON.stringify(board).replace(/</g, "\\u003c")}</script>\n`}<script src="${appAssets(SCRIPT, PAGE_CSS).js.name}"></script>
</body>
</html>
`;
}
