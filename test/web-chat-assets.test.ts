import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { CHAT_SCRIPT } from "../src/web/chat-client";
import { serveWebChatAsset, webChatAssets } from "../src/web/chat-page";
import { CHAT_CSS } from "../src/web/chat-style";

/** Serves `path` through `serveWebChatAsset` and returns the raw bytes as sent (no fetch decompression). */
async function raw(path: string, acceptEncoding?: string): Promise<{ response: Response; bytes: Uint8Array }> {
	const response = serveWebChatAsset(
		new Request(`http://x${path}`, {
			headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding },
		}),
		path,
		true,
		{},
	);
	if (response === undefined) throw new Error(`no chat asset for ${path}`);
	return { response, bytes: new Uint8Array(await response.arrayBuffer()) };
}

describe("chat assets serve their precomputed gzip", () => {
	test("Accept-Encoding: gzip gets content-encoding: gzip and gunzips to the source", async () => {
		const assets = webChatAssets();
		for (const [asset, source] of [
			[assets.js, CHAT_SCRIPT],
			[assets.css, CHAT_CSS],
		] as const) {
			const { response, bytes } = await raw(`/${asset.name}`, "gzip, deflate");
			expect(response.status).toBe(200);
			expect(response.headers.get("content-encoding")).toBe("gzip");
			expect(response.headers.get("vary")).toContain("accept-encoding");
			expect(bytes.byteLength).toBeLessThan(source.length);
			expect(gunzipSync(bytes).toString("utf-8")).toBe(source);
		}
	});

	test("without gzip in Accept-Encoding the same bodies come uncompressed", async () => {
		const assets = webChatAssets();
		for (const [asset, source] of [
			[assets.js, CHAT_SCRIPT],
			[assets.css, CHAT_CSS],
		] as const) {
			for (const accept of [undefined, "gzip;q=0", "br"]) {
				const { response, bytes } = await raw(`/${asset.name}`, accept);
				expect(response.status).toBe(200);
				expect(response.headers.get("content-encoding")).toBeNull();
				expect(new TextDecoder().decode(bytes)).toBe(source);
			}
		}
	});

	test("HEAD with gzip accepted still answers gzip headers and an empty body", async () => {
		const assets = webChatAssets();
		const response = serveWebChatAsset(
			new Request(`http://x/${assets.js.name}`, { method: "HEAD", headers: { "accept-encoding": "gzip" } }),
			`/${assets.js.name}`,
			true,
			{},
		);
		expect(response?.status).toBe(200);
		expect(response?.headers.get("content-encoding")).toBe("gzip");
		expect(await response?.text()).toBe("");
	});
});
