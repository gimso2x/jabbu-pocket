import { describe, expect, test } from "bun:test";
import { renderHerdrAgentsBlock } from "../src/dashboard/ops-views";
import type { DashboardSnapshot } from "../src/dashboard/snapshot";

const head = (title: string, count: number | string | undefined) => `<h>${title}:${count ?? "-"}</h>`;
const badge = (text: string) => `<b>${text}</b>`;
const state = (name: string) => `<s>${name}</s>`;
const render = (herdr: DashboardSnapshot["herdr"]) => renderHerdrAgentsBlock(herdr, head, badge, state);

describe("renderHerdrAgentsBlock", () => {
	test("an install without herdr renders nothing instead of a failed host", () => {
		expect(render({ ok: true, hosts: [{ host: "local", ok: false, error: "herdr is not configured" }] })).toBe("");
	});

	test("a real host failure is still shown", () => {
		const html = render({ ok: true, hosts: [{ host: "wsl", ok: false, error: "ssh: connect refused" }] });
		expect(html).toContain("호스트 연결 실패");
		expect(html).toContain("ssh: connect refused");
	});
});
