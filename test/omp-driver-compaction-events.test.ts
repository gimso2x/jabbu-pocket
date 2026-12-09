import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { OmpEvent } from "../src/omp/driver";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import { FakeOmpPeer, fakeOmpExecutable } from "./helpers/fake-omp-rpc";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const tempDirs: string[] = [];
afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test("RpcOmpDriver forwards auto_compaction_start/_end once each, with every field, and not other session notices", async () => {
	const dir = trackedTempDir(tempDirs, "jabbu-compaction-events-");
	const peer = new FakeOmpPeer();
	const driver = new RpcOmpDriver({
		ompExecutable: fakeOmpExecutable(dir),
		cwd: join(dir, "ws"),
		sessionDir: join(dir, "s"),
		spawn: peer.spawn,
	});
	await driver.start();
	const received: OmpEvent[] = [];
	const barrier = Promise.withResolvers<void>();
	driver.onEvent((event) => {
		if (event.type === "extension_ui_request") barrier.resolve();
		else received.push(event);
	});
	try {
		const start = { type: "auto_compaction_start", reason: "threshold", action: "context-full" };
		const skipped = {
			type: "auto_compaction_end",
			action: "context-full",
			aborted: false,
			willRetry: false,
			skipped: true,
		};
		const done = {
			type: "auto_compaction_end",
			action: "context-full",
			result: { summary: "s", tokensBefore: 120_005 },
			aborted: false,
			willRetry: false,
		};
		// The extension_ui_request frame is pushed last: when it arrives every frame before it was read.
		for (const frame of [start, skipped, { type: "notice", text: "n" }, start, done]) peer.push(frame);
		peer.push({ type: "extension_ui_request", method: "notify", id: "barrier" });
		await barrier.promise;
		expect(received).toEqual([start, skipped, start, done]);
	} finally {
		await driver.stop();
	}
});
