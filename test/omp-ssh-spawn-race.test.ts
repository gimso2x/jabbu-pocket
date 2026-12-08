import { expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";

/**
 * `configTargetPath` reads the overlay file once: if the file changes between the sha read and the content read,
 * the remote path names one content while the upload carries another. This file imports `ssh-rpc-spawn` only after
 * mocking `node:fs`, so the mock reaches the module (a static import would cache the real `readFileSync`).
 */
test("a file that changes mid-read keeps its sha and its uploaded content together (r69 F7)", async () => {
	const realFs = await import("node:fs");
	let overlayReads = 0;
	mock.module("node:fs", () => ({
		...realFs,
		readFileSync: ((path: unknown, ...rest: unknown[]) => {
			if (path === "/srv/local/overlay.yml") {
				overlayReads += 1;
				return Buffer.from(overlayReads === 1 ? "model: a\n" : "model: b\n");
			}
			return (realFs.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof realFs.readFileSync,
	}));
	const { buildRemoteScript } = await import("../src/omp/ssh-rpc-spawn");
	const script = buildRemoteScript(
		{
			sshTarget: "worker@node2",
			remoteCwd: "/srv/work/proj",
			remoteSessionDir: "/srv/session",
			overlayDir: "/srv/overlays",
		},
		["/usr/local/bin/omp", "--config", "/srv/local/overlay.yml"],
	);
	const shaA = createHash("sha256").update("model: a\n").digest("hex");
	const base64A = Buffer.from("model: a\n").toString("base64");
	expect(overlayReads).toBe(1);
	expect(script).toContain(`'/srv/overlays/${shaA}.yml'`);
	expect(script).toContain(`printf '%s' '${base64A}'`);
});
