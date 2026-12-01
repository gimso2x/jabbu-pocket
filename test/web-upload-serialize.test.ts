import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWebUpload, WEB_UPLOAD_MAX_BYTES, webUploadRoot } from "../src/web/upload";

/** How long any awaited event may take before the test fails (a bound, not a sleep). */
const WAIT_MS = 5_000;

let home = "";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-web-upload-serial-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

// Lets the event loop run queued microtasks and one macrotask turn, so a second upload that is free
// to start would have finished writing its file by the time this resolves.
async function drain(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
}

function uploadRequest(body: Uint8Array | ReadableStream<Uint8Array>): Request {
	return new Request("http://x/api/web/upload", {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "x-filename": "a.bin" },
		body,
		duplex: "half",
	});
}

describe("web uploads run one at a time", () => {
	test("a second upload writes nothing while the first is still streaming", async () => {
		let releaseFirst!: () => void;
		const firstReleased = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let firstStarted!: () => void;
		const firstStartedPromise = new Promise<void>((resolve) => {
			firstStarted = resolve;
		});
		// Bun pulls a stream body eagerly, so the first pull marks the upload as streaming, not as read.
		let started = false;
		const firstBody = new ReadableStream<Uint8Array>({
			pull(controller) {
				firstStarted();
				if (started) return;
				started = true;
				void firstReleased.then(() => {
					controller.enqueue(new TextEncoder().encode("x"));
					controller.close();
				});
			},
		});

		const a = saveWebUpload(uploadRequest(firstBody), home);
		const b = saveWebUpload(uploadRequest(new TextEncoder().encode("y")), home);
		await firstStartedPromise;
		await drain();
		// The first upload is still mid-body and the second is queued behind it: nothing written yet.
		expect(readdirSync(webUploadRoot(home))).toEqual([]);

		releaseFirst();
		const [first, second] = await Promise.all([a, b]);
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		expect(readdirSync(webUploadRoot(home))).toHaveLength(2);
	});

	test("uploads past a queue of 4 waiting are refused 429 at once", async () => {
		let releaseFirst!: () => void;
		const firstReleased = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let firstStarted!: () => void;
		const firstStartedPromise = new Promise<void>((resolve) => {
			firstStarted = resolve;
		});
		// Bun pulls a stream body eagerly, so the first pull marks the upload as streaming, not as read.
		let started = false;
		const firstBody = new ReadableStream<Uint8Array>({
			pull(controller) {
				firstStarted();
				if (started) return;
				started = true;
				void firstReleased.then(() => {
					controller.enqueue(new TextEncoder().encode("x"));
					controller.close();
				});
			},
		});

		const first = saveWebUpload(uploadRequest(firstBody), home);
		await firstStartedPromise;
		// Four more queue behind the stalled head; the fifth is refused at once instead of queueing.
		const queued = Array.from({ length: 4 }, () => saveWebUpload(uploadRequest(new TextEncoder().encode("y")), home));
		const refused = saveWebUpload(uploadRequest(new TextEncoder().encode("z")), home);
		// The refusal resolves promptly while the head is still stalled: had it queued, this would hang.
		const { promise: expired, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(() => reject(new Error("the excess upload queued instead of refusing 429")), WAIT_MS);
		try {
			await Promise.race([refused, expired]);
		} finally {
			clearTimeout(timer);
		}
		expect(await refused).toEqual({ ok: false, status: 429, error: "upload_busy" });

		releaseFirst();
		const [head, ...rest] = await Promise.all([first, ...queued]);
		expect(head.ok).toBe(true);
		expect(rest.every((result) => result.ok)).toBe(true);
		expect(readdirSync(webUploadRoot(home))).toHaveLength(5);
	});

	test("an oversized declared body is refused 413 at once instead of queueing behind a stalled upload", async () => {
		let releaseFirst!: () => void;
		const firstReleased = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let firstStarted!: () => void;
		const firstStartedPromise = new Promise<void>((resolve) => {
			firstStarted = resolve;
		});
		// Bun pulls a stream body eagerly, so the first pull marks the upload as streaming, not as read.
		let started = false;
		const firstBody = new ReadableStream<Uint8Array>({
			pull(controller) {
				firstStarted();
				if (started) return;
				started = true;
				void firstReleased.then(() => {
					controller.enqueue(new TextEncoder().encode("x"));
					controller.close();
				});
			},
		});

		const first = saveWebUpload(uploadRequest(firstBody), home);
		await firstStartedPromise;
		// A declared body over the cap (25 MiB + 1 raw, 200 MiB multipart) with only 1 byte actually behind
		// it: the refusal must come from the header alone, while the head is still stalled.
		const overRaw = saveWebUpload(
			new Request("http://x/api/web/upload", {
				method: "POST",
				headers: {
					"content-type": "application/octet-stream",
					"content-length": String(WEB_UPLOAD_MAX_BYTES + 1),
					"x-filename": "huge.bin",
				},
				body: new TextEncoder().encode("x"),
				duplex: "half",
			}),
			home,
		);
		const overMultipart = saveWebUpload(
			new Request("http://x/api/web/upload", {
				method: "POST",
				headers: {
					"content-type": "multipart/form-data; boundary=----test",
					"content-length": String(200 * 1024 * 1024),
				},
				body: new TextEncoder().encode("x"),
				duplex: "half",
			}),
			home,
		);
		// Either refusal resolves promptly while the head is still stalled: had it queued, this would hang.
		const { promise: expired, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(() => reject(new Error("the oversized upload queued instead of refusing 413")), WAIT_MS);
		try {
			await Promise.race([Promise.all([overRaw, overMultipart]), expired]);
		} finally {
			clearTimeout(timer);
		}
		expect(await overRaw).toEqual({ ok: false, status: 413, error: "file_too_large" });
		expect(await overMultipart).toEqual({ ok: false, status: 413, error: "file_too_large" });

		releaseFirst();
		expect((await first).ok).toBe(true);
	});
});
