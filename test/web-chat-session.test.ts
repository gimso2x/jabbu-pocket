import { describe, expect, test } from "bun:test";
import { CHAT_SCRIPT } from "../src/web/chat-client";
import { CHAT_STREAM_SCRIPT } from "../src/web/chat-client-stream";
import { CHAT_CSS } from "../src/web/chat-style";

describe("web chat session expiry", () => {
	test("the client script still parses as JavaScript", () => {
		expect(() => new Function(CHAT_SCRIPT)).not.toThrow();
		expect(CHAT_SCRIPT).toContain("const openStream = () => {");
		expect(CHAT_STREAM_SCRIPT).toContain("const openStream = () => {");
	});

	test("a 401 shows a session-expired banner with a reload button and stops the stream", () => {
		// Both the GET and the POST path distinguish a 401 (the banner hook appears twice).
		expect(CHAT_SCRIPT.split("if (res.status === 401) showSessionExpired();").length - 1).toBe(2);
		expect(CHAT_SCRIPT).toContain("세션이 만료됐어요. 다시 로그인하려면 페이지를 새로고침해 주세요.");
		expect(CHAT_SCRIPT).toContain("wc-session-bar");
		expect(CHAT_SCRIPT).toContain('btn.textContent = "새로고침";');
		expect(CHAT_SCRIPT).toContain("location.reload()");
		expect(CHAT_SCRIPT).toContain("if (sessionExpired) { setSseState(false); return; }");
		expect(CHAT_CSS).toContain(".wc-session-bar");
	});

	test("a stream error probes for a 401 instead of retrying blindly", () => {
		expect(CHAT_STREAM_SCRIPT).toContain("es.onerror = () => {");
		expect(CHAT_STREAM_SCRIPT).toContain('void apiGet("api/web/conversations?" + botQs())');
		expect(CHAT_STREAM_SCRIPT).toContain("if (sessionExpired) { es?.close(); return; }");
	});

	test("a reset event re-fetches the conversation from after=0 (r52 F3)", () => {
		expect(CHAT_STREAM_SCRIPT).toContain('es.addEventListener("reset", () => {');
		expect(CHAT_STREAM_SCRIPT).toContain("void selectConversation(activeConv, false);");
	});

	test("a CSRF mismatch refreshes the token once and retries the POST a single time", () => {
		expect(CHAT_SCRIPT).toContain('if (res.status === 403 && data.error === "csrf_mismatch" && !retried) {');
		expect(CHAT_SCRIPT).toContain('await apiGet("api/web/conversations?" + botQs());');
		expect(CHAT_SCRIPT).toContain("return apiPost(path, body, isForm, true);");
	});
});
