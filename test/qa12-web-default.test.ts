import { describe, expect, test } from "bun:test";
import type { JabbuConfig } from "../src/config";
import { DEFAULT_BOT_NAME, resolveWebBots, soleWebBot } from "../src/web/bots";
import { renderWebChatPage } from "../src/web/chat-page";

describe("qa12 item 10: neutral default bot identity on web chat", () => {
	test("resolveWebBots, soleWebBot and renderWebChatPage default to DEFAULT_BOT_NAME without a displayName", async () => {
		const config = {
			channels: { web: { enabled: true } },
		} as unknown as JabbuConfig;
		const resolved = resolveWebBots("/tmp/custom-home", config, async () => ({ ok: true }));
		expect(resolved).toHaveLength(1);
		expect(resolved[0]?.id).toBe("custom-home");
		expect(resolved[0]?.name).toBe(DEFAULT_BOT_NAME);
		expect(DEFAULT_BOT_NAME).toBe("봇");

		const sole = soleWebBot("/tmp/.jabbu", undefined, async () => ({ ok: true }));
		expect(sole.id).toBe("main");
		expect(sole.name).toBe(DEFAULT_BOT_NAME);
		expect(sole.accent).toBe("#58A6FF");

		const html = renderWebChatPage({
			conversations: [],
			activeConversation: "",
			messages: [],
			csrfToken: "tok",
		});
		expect(html).toContain(DEFAULT_BOT_NAME);
		expect(html).toContain('"activeBot":"main"');
	});

	test("the chat page declares its own icon, so the browser never asks the server for /favicon.ico (404)", () => {
		const html = renderWebChatPage({ conversations: [], activeConversation: "", messages: [], csrfToken: "tok" });
		expect(html).toContain('<link rel="icon" href="data:,">');
	});
});
