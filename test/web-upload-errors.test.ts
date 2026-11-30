import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { saveWebUpload } from "../src/web/upload";

describe("web upload server-side failures are 5xx, not 400", () => {
	test("a filesystem failure resolving the upload dir is 500 upload_failed", async () => {
		// /proc is read-only, so creating the upload dir under it fails before any file is written.
		const request = new Request("http://x/api/web/upload", {
			method: "POST",
			headers: { "content-type": "application/octet-stream", "x-filename": "a.bin" },
			body: new TextEncoder().encode("x"),
			duplex: "half",
		});
		const result = await saveWebUpload(request, join("/proc", String(process.pid)));
		expect(result).toEqual({ ok: false, status: 500, error: "upload_failed" });
	});
});
