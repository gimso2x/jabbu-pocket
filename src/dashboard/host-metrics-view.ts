import type { HostMetricsBodyView } from "../ops/host-metrics";
import { esc } from "./text";

/**
 * Self-contained host-metrics body renderer shipped into `SCRIPT` (`html.ts`) beside `renderDashboardMain`.
 * Keep it free of module-level helpers except shipped globals (`esc`).
 */

/** Renders CPU load, memory/swap/pressure, and browser process breakdown bars. */
export function renderHostMetricsBody(m: HostMetricsBodyView): string {
	const cpuTone = m.cpuPct >= 100 ? " is-danger" : m.cpuPct >= 80 ? " is-warn" : "";
	const memTone =
		m.memUsedPct >= 90 || m.pressure === "full"
			? " is-danger"
			: m.memUsedPct >= 75 || m.pressure === "some"
				? " is-warn"
				: "";
	const br = m.browsers;
	const brTone = br === undefined ? "" : br.rssMb >= 4096 || br.total >= 30 ? " is-warn" : "";
	const gb = (mb: number): string => `${(mb / 1024).toFixed(1)} GB`;
	const rssTxt = br === undefined ? "-" : br.rssMb >= 1024 ? gb(br.rssMb) : `${Math.round(br.rssMb)} MB`;
	const swapTxt = m.swapTotalMb > 0 ? `스왑 ${gb(m.swapUsedMb)} / ${gb(m.swapTotalMb)}` : "스왑 없음";
	const presTxt = m.pressure === undefined ? "" : `pressure ${esc(m.pressure)} · `;
	const cpuBar = `<div class="res-item${cpuTone}"><div class="res-top"><span>CPU</span><b>${m.load1.toFixed(2)} / ${m.cpuCores}코어 · ${m.cpuPct}%</b></div><span class="meter" role="img" aria-label="CPU ${m.cpuPct}%"><i style="width:${Math.min(100, m.cpuPct)}%"></i></span><p class="res-sub">부하 5분 ${m.load5.toFixed(2)} · 15분 ${m.load15.toFixed(2)}</p></div>`;
	const memBar = `<div class="res-item${memTone}"><div class="res-top"><span>메모리</span><b>${m.memAvailPct}% 여유 (${m.memUsedPct}% 사용)</b></div><span class="meter" role="img" aria-label="메모리 사용 ${m.memUsedPct}%"><i style="width:${Math.min(100, m.memUsedPct)}%"></i></span><p class="res-sub">${presTxt}가용 ${gb(m.memAvailMb)} / ${gb(m.memTotalMb)} · ${swapTxt}</p></div>`;
	const brBar =
		br === undefined
			? `<div class="res-item"><div class="res-top"><span>브라우저</span><b>-</b></div><p class="res-sub">브라우저 데이터 없음</p></div>`
			: `<div class="res-item${brTone}"><div class="res-top"><span>브라우저</span><b>${br.total}개 · ${rssTxt}</b></div><p class="res-sub">Chrome ${br.chrome} · headless ${br.headless} · Playwright ${br.playwright} · agent-browser ${br.agentBrowser}</p></div>`;
	return `<div class="res-list">${cpuBar}${memBar}${brBar}</div>`;
}
