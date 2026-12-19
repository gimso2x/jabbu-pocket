// `callDaemonWhenUp`: a request that found nobody listening is sent again while the daemon restarts; a request that
// went out is never repeated.
import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	callDaemon,
	callDaemonWhenUp,
	DAEMON_RETRY_MS,
	IPC_MAX_LINE_BYTES,
	IpcBadReply,
	IpcNotListening,
	startIpcServer,
} from "../src/daemon/ipc";
import { overCap } from "../src/daemon/ipc-pump";
import { IpcNoResponse } from "../src/ipc-errors";

/** A fake clock the fake sleep moves. */
function clock() {
	let at = 0;
	const sleeps: number[] = [];
	return {
		sleeps,
		now: () => at,
		sleep: async (ms: number) => {
			sleeps.push(ms);
			at += ms;
		},
	};
}

describe("startIpcServer connection bounds", () => {
	/** A raw client on `path`: `send` on open, reports whether the server ended the socket. */
	async function rawClient(
		path: string,
		send: (s: Bun.Socket<undefined>) => void,
	): Promise<{ ended: boolean; socket: Bun.Socket<undefined> }> {
		let ended = false;
		const closed = Promise.withResolvers<void>();
		const socket = await Bun.connect({
			unix: path,
			socket: {
				open: send,
				data() {},
				close() {
					ended = true;
					closed.resolve();
				},
				error() {
					closed.resolve();
				},
			},
		});
		// sleep-ok: upper bound on waiting for the server to end the socket.
		await Promise.race([closed.promise, Bun.sleep(5000)]);
		return { ended, socket };
	}

	test("a connection holding a partial line past the idle timeout is ended", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-idle-"));
		const path = join(dir, "s.sock");
		const server = startIpcServer(path, async () => ({ ok: true }), { idleTimeoutMs: 50 });
		try {
			const { ended, socket } = await rawClient(path, (s) => {
				s.write(Buffer.from('{"op":"x"'));
			});
			expect(ended).toBe(true);
			socket.end();
		} finally {
			await server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a connection trickling partial bytes without a newline still hits the idle timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-trickle-"));
		const path = join(dir, "s.sock");
		const server = startIpcServer(path, async () => ({ ok: true }), { idleTimeoutMs: 60 });
		let trickle: ReturnType<typeof setInterval> | undefined;
		try {
			const { ended, socket } = await rawClient(path, (s) => {
				s.write(Buffer.from('{"op":"'));
				// sleep-ok: trickle partial bytes faster than the 60 ms idle timeout to prove they do not refresh it.
				trickle = setInterval(() => {
					s.write(Buffer.from("x"));
				}, 15);
			});
			expect(ended).toBe(true);
			socket.end();
		} finally {
			if (trickle !== undefined) clearInterval(trickle);
			await server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a slow handler past the idle timeout is not cut off while its request is in flight", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-busy-"));
		const path = join(dir, "s.sock");
		const server = startIpcServer(
			path,
			async () => {
				// sleep-ok: the handler must still be running past the 50 ms idle timeout, so the timer must not end the socket.
				await Bun.sleep(200);
				return { ok: true };
			},
			{ idleTimeoutMs: 50 },
		);
		try {
			expect(await callDaemon(path, { op: "x" }, 10_000)).toEqual({ ok: true });
		} finally {
			await server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a connection pipelining past the pending cap is ended, and the server keeps serving", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-pend-"));
		const path = join(dir, "s.sock");
		const handled: unknown[] = [];
		const server = startIpcServer(
			path,
			async (request) => {
				handled.push(request);
				// sleep-ok: the first handler must still be running when the later lines arrive, so the cap is hit.
				await Bun.sleep(100);
				return { ok: true };
			},
			{ maxPending: 2 },
		);
		try {
			const { ended, socket } = await rawClient(path, (s) => {
				s.write(Buffer.from('{"op":"a"}\n{"op":"b"}\n{"op":"c"}\n'));
			});
			expect(ended).toBe(true);
			expect(handled.length).toBeLessThan(3);
			socket.end();
			expect(await callDaemon(path, { op: "later" })).toEqual({ ok: true });
		} finally {
			await server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a connection whose buffered replies pass the out cap is ended mid-reply", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-out-"));
		const path = join(dir, "s.sock");
		const blob = "x".repeat(4 * 1024 * 1024);
		const server = startIpcServer(path, async () => ({ blob }), { maxOutBytes: 1024 });
		try {
			let received = 0;
			let ended = false;
			const closed = Promise.withResolvers<void>();
			const socket = await Bun.connect({
				unix: path,
				socket: {
					open(s) {
						s.write(Buffer.from('{"op":"big"}\n'));
					},
					data(_s, chunk) {
						received += chunk.length;
					},
					close() {
						ended = true;
						closed.resolve();
					},
					error() {
						closed.resolve();
					},
				},
			});
			// sleep-ok: upper bound on waiting for the server to end the socket.
			await Promise.race([closed.promise, Bun.sleep(5000)]);
			expect(ended).toBe(true);
			// The full reply is ~4 MiB; over the cap the socket is ended after the first flush, so only part arrives.
			expect(received).toBeLessThan(1024 * 1024);
			socket.end();
		} finally {
			await server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("callDaemon malformed reply", () => {
	/** A fake daemon at `<home>/jabbu.sock` that answers `line` then closes. */
	function garbledDaemon(home: string, line: string): ReturnType<typeof Bun.listen> {
		return Bun.listen({
			unix: join(home, "jabbu.sock"),
			socket: {
				data() {},
				open(s) {
					s.write(Buffer.from(line));
					s.end();
				},
			},
		});
	}

	test("a truncated reply line rejects with IpcBadReply, an IpcNoResponse, not a raw SyntaxError", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-bad-"));
		const listener = garbledDaemon(dir, '{"ok":true,"stat\n');
		try {
			const error = await callDaemon(join(dir, "jabbu.sock"), { op: "x" }).then(
				() => null,
				(error: unknown) => error,
			);
			expect(error).toBeInstanceOf(IpcBadReply);
			expect(error).toBeInstanceOf(IpcNoResponse);
		} finally {
			listener.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("startIpcServer stop drains in-flight answers", () => {
	test("stop() waits for a slow handler, so the client still receives its reply", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-stop-"));
		const path = join(dir, "s.sock");
		const started = Promise.withResolvers<void>();
		const server = startIpcServer(path, async () => {
			started.resolve();
			// sleep-ok: the handler must still be running when stop() is called, so the drain is exercised.
			await Bun.sleep(100);
			return { ok: true };
		});
		try {
			const answered = callDaemon(path, { op: "x" }, 10_000);
			await started.promise;
			await server.stop();
			expect(await answered).toEqual({ ok: true });
			expect(existsSync(path)).toBe(false);
			await expect(callDaemon(path, { op: "x" }, 1_000)).rejects.toBeInstanceOf(IpcNotListening);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("startIpcServer stop drains a slow reader's reply", () => {
	test("stop() waits for a large reply to drain onto a paused reader, so the client receives it whole", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-drain-"));
		const path = join(dir, "s.sock");
		const PAD = 1024 * 1024;
		const started = Promise.withResolvers<void>();
		const server = startIpcServer(path, async () => {
			started.resolve();
			// sleep-ok: the answer must be attempted into a client that already paused, so the reply is only partly written.
			await Bun.sleep(100);
			return { ok: true, pad: "x".repeat(PAD) };
		});
		try {
			const chunks: Buffer[] = [];
			const full = Promise.withResolvers<void>();
			const expected = Buffer.byteLength(`${JSON.stringify({ ok: true, pad: "x".repeat(PAD) })}\n`);
			const client = net.connect({ path });
			client.on("connect", () => {
				client.pause();
				client.write('{"op":"x"}\n');
			});
			client.on("data", (chunk) => {
				chunks.push(Buffer.from(chunk));
				if (Buffer.concat(chunks).length >= expected) full.resolve();
			});
			client.on("error", () => full.resolve());
			await started.promise;
			// sleep-ok: the handler's 100ms sleep must have elapsed, so the answer was attempted into the paused client.
			await Bun.sleep(200);
			const stopping = server.stop();
			client.resume();
			await stopping;
			// sleep-ok: upper bound on waiting for the drained reply.
			await Promise.race([full.promise, Bun.sleep(5000)]);
			const received = Buffer.concat(chunks).toString();
			expect(received.length).toBe(expected);
			expect(JSON.parse(received).pad).toHaveLength(PAD);
			expect(existsSync(path)).toBe(false);
			client.destroy();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("callDaemonWhenUp", () => {
	test("nobody listening twice, then the new daemon answers: three attempts, two pauses", async () => {
		const c = clock();
		let calls = 0;
		const call = async () => {
			calls += 1;
			if (calls < 3) throw new IpcNotListening("Failed to connect");
			return { ok: true };
		};
		expect(await callDaemonWhenUp("/sock", {}, 60_000, { call, ...c })).toEqual({ ok: true });
		expect(calls).toBe(3);
		expect(c.sleeps).toEqual([DAEMON_RETRY_MS, DAEMON_RETRY_MS]);
	});

	test("a request that went out (no answer) is not sent again", async () => {
		const c = clock();
		let calls = 0;
		const call = async () => {
			calls += 1;
			throw new IpcNoResponse("ipc timeout");
		};
		await expect(callDaemonWhenUp("/sock", {}, 60_000, { call, ...c })).rejects.toBeInstanceOf(IpcNoResponse);
		expect(calls).toBe(1);
	});

	test("still nobody at the deadline: the last IpcNotListening is thrown", async () => {
		const c = clock();
		let calls = 0;
		const call = async () => {
			calls += 1;
			throw new IpcNotListening("Failed to connect");
		};
		await expect(callDaemonWhenUp("/sock", {}, 5 * DAEMON_RETRY_MS, { call, ...c })).rejects.toBeInstanceOf(
			IpcNotListening,
		);
		expect(calls).toBe(6);
	});

	test("callDaemon rejects with IpcNotListening on a socket nobody serves, and answers once a server is up", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-ipc-up-"));
		const path = join(dir, "jabbu.sock");
		try {
			await expect(callDaemon(path, { op: "x" })).rejects.toBeInstanceOf(IpcNotListening);
			const server = startIpcServer(path, async () => ({ ok: true }));
			try {
				expect(await callDaemon(path, { op: "x" })).toEqual({ ok: true });
			} finally {
				server.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("startIpcServer socket path", () => {
	test("a directory at the socket path refuses with a remove-it-by-hand error and stays put", () => {
		const dir = mkdtempSync(join(tmpdir(), "ipc-dir-"));
		const path = join(dir, "jabbu.sock");
		mkdirSync(path);
		try {
			expect(() => startIpcServer(path, async () => ({ ok: true }))).toThrow(
				/ipc socket path .* is not a regular file \(remove or move it by hand\)/,
			);
			expect(statSync(path).isDirectory()).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a symlink at the socket path is unlinked and the server answers; the target is untouched", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ipc-link-"));
		const target = join(dir, "target");
		const path = join(dir, "jabbu.sock");
		writeFileSync(target, "stale");
		symlinkSync(target, path);
		const server = startIpcServer(path, async () => ({ ok: true }));
		try {
			expect(await callDaemon(path, { op: "x" })).toEqual({ ok: true });
			expect(readFileSync(target, "utf8")).toBe("stale");
		} finally {
			server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a live socket at the path is unlinked and the new server answers (a restart in the same home)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ipc-sock-"));
		const path = join(dir, "jabbu.sock");
		const first = startIpcServer(path, async () => ({ ok: "first" }));
		try {
			const second = startIpcServer(path, async () => ({ ok: "second" }));
			try {
				expect(await callDaemon(path, { op: "x" })).toEqual({ ok: "second" });
			} finally {
				second.stop();
			}
		} finally {
			first.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("startIpcServer input cap", () => {
	const CAP = IPC_MAX_LINE_BYTES;

	/** Sends `payload` to a fresh server and reports what the handler saw and whether the server closed first. */
	async function send(payload: Buffer): Promise<{ handled: unknown[]; reply: string; closedWithoutReply: boolean }> {
		const dir = mkdtempSync(join(tmpdir(), "ipc-cap-"));
		const path = join(dir, "s.sock");
		const handled: unknown[] = [];
		const server = startIpcServer(path, async (request) => {
			handled.push(request);
			return { ok: true };
		});
		try {
			let reply = "";
			const gone = Promise.withResolvers<void>();
			let rest = payload;
			const write = (s: Bun.Socket<undefined>): void => {
				if (rest.length > 0) rest = rest.subarray(s.write(rest));
			};
			await Bun.connect({
				unix: path,
				socket: {
					open: write,
					drain: write,
					data(_s, chunk) {
						reply += chunk.toString();
					},
					close() {
						gone.resolve();
					},
					error() {
						gone.resolve();
					},
				},
			});
			await Promise.race([gone.promise, Bun.sleep(5000)]); // sleep-ok: upper bound on waiting for the close
			return { handled, reply, closedWithoutReply: reply === "" };
		} finally {
			server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	/** One JSON line of exactly `bytes` bytes (newline not counted): `unit` repeated, topped up with ASCII, then the newline. */
	function line(bytes: number, unit = "a"): Buffer {
		const pad = bytes - Buffer.byteLength('{"p":""}');
		const units = Math.floor(pad / Buffer.byteLength(unit));
		const rest = pad - units * Buffer.byteLength(unit);
		return Buffer.from(`{"p":"${unit.repeat(units)}${"a".repeat(rest)}"}\n`);
	}

	test("a line of exactly the cap is handled; one byte more is dropped, newline in the same chunk or not", async () => {
		const ok = await send(line(CAP));
		expect(ok.handled).toHaveLength(1);
		expect(ok.reply).toContain('"ok":true');
		const over = await send(line(CAP + 1));
		expect(over.handled).toHaveLength(0);
		expect(over.closedWithoutReply).toBe(true);
	});

	test("the cap counts bytes, not characters: a multibyte line over the cap is dropped though it is under it in characters", async () => {
		// 3-byte characters: CAP / 3 + 1 of them is more than CAP bytes but fewer than CAP characters.
		const over = await send(line(CAP + 2, "가"));
		expect(line(CAP + 2, "가").length - 1).toBe(CAP + 2);
		expect(over.handled).toHaveLength(0);
		expect(over.closedWithoutReply).toBe(true);
		const ok = await send(line(CAP - 1, "가"));
		expect(ok.handled).toHaveLength(1);
	});

	test("a line over the cap that never gets its newline is dropped and the server keeps serving", async () => {
		const over = await send(Buffer.alloc(CAP + 1024 * 1024, "a"));
		expect(over.handled).toHaveLength(0);
		expect(over.closedWithoutReply).toBe(true);
		expect((await send(Buffer.from('{"op":"ping"}\n'))).handled).toEqual([{ op: "ping" }]);
	});
});

describe("startIpcServer pipelining", () => {
	/** A server whose first request is slow; the test resolves once two reply lines arrived. */
	async function pipelined(send: (s: Bun.Socket<undefined>) => void): Promise<{ handled: unknown[]; replies: string }> {
		const dir = mkdtempSync(join(tmpdir(), "ipc-pipe-"));
		const path = join(dir, "s.sock");
		const handled: unknown[] = [];
		const server = startIpcServer(path, async (request) => {
			handled.push(request);
			const op = (request as { op?: string }).op;
			// sleep-ok: the first handler must still be running when the second line arrives, so order proves serialization.
			if (op === "slow") await Bun.sleep(100);
			return { op };
		});
		try {
			const chunks: string[] = [];
			const done = Promise.withResolvers<void>();
			const finish = () => {
				if (
					chunks
						.join("")
						.split("\n")
						.filter((line) => line !== "").length >= 2
				)
					done.resolve();
			};
			await Bun.connect({
				unix: path,
				socket: {
					open: send,
					data(_s, chunk) {
						chunks.push(chunk.toString());
						finish();
					},
					close() {
						done.resolve();
					},
					error() {
						done.resolve();
					},
				},
			});
			// sleep-ok: upper bound on waiting for the pipelined replies.
			await Promise.race([done.promise, Bun.sleep(5000)]);
			return { handled, replies: chunks.join("") };
		} finally {
			server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	test("two lines in one chunk are both answered, in order, even when the first handler is slow", async () => {
		const { handled, replies } = await pipelined((s) => {
			s.write(Buffer.from('{"op":"slow"}\n{"op":"fast"}\n'));
		});
		expect(handled).toEqual([{ op: "slow" }, { op: "fast" }]);
		expect(replies).toBe('{"op":"slow"}\n{"op":"fast"}\n');
	});

	test("a second line sent while the first is still running is answered after it, not instead of it", async () => {
		const { handled, replies } = await pipelined((s) => {
			s.write(Buffer.from('{"op":"slow"}\n'));
			// sleep-ok: the second line must arrive while the first handler still runs (100ms).
			setTimeout(() => s.write(Buffer.from('{"op":"fast"}\n')), 10);
		});
		expect(handled).toEqual([{ op: "slow" }, { op: "fast" }]);
		expect(replies).toBe('{"op":"slow"}\n{"op":"fast"}\n');
	});
});

describe("overCap across pipelined lines", () => {
	test("bytes after the first newline count toward the next line's cap", () => {
		const state = { bytes: 0, dropped: false };
		expect(overCap(state, Buffer.from("abc\n12345678"), 10)).toBe(false);
		expect(state.bytes).toBe(8);
		expect(overCap(state, Buffer.from("901\n"), 10)).toBe(true);
	});

	test("several complete lines in one chunk are each capped on their own", () => {
		const state = { bytes: 0, dropped: false };
		expect(overCap(state, Buffer.from("abc\ndef\n"), 10)).toBe(false);
		expect(state.bytes).toBe(0);
		expect(overCap(state, Buffer.from("12345678901\n"), 10)).toBe(true);
	});
});

describe("callDaemon reply cap", () => {
	const CAP = IPC_MAX_LINE_BYTES;

	/** A stub Unix server that streams `payload` (in drain-sized pieces), then holds the connection open. */
	function floodServer(path: string, payload: Buffer): Bun.UnixSocketListener<undefined> {
		let rest = payload;
		const write = (s: Bun.Socket<undefined>): void => {
			if (rest.length > 0) rest = rest.subarray(s.write(rest));
		};
		return Bun.listen({
			unix: path,
			socket: {
				open: write,
				drain: write,
				data() {},
				close() {},
				error() {},
			},
		});
	}

	/** One JSON line of exactly `bytes` bytes (newline not counted). */
	function line(bytes: number): Buffer {
		const pad = bytes - Buffer.byteLength('{"ok":true}');
		return Buffer.from(`{"ok":true${" ".repeat(pad)}}\n`);
	}

	test("a newline-less reply past the cap rejects fast with IpcNoResponse, not the timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ipc-reply-cap-"));
		const path = join(dir, "s.sock");
		const server = floodServer(path, Buffer.alloc(CAP + 1, 0x61));
		try {
			const error = await callDaemon(path, { op: "status" }, 10_000).then(
				() => null,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(IpcNoResponse);
			expect((error as Error).message).toMatch(/ipc response over \d+ bytes/);
		} finally {
			server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a reply line of exactly the cap is accepted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ipc-reply-cap-"));
		const path = join(dir, "s.sock");
		const server = floodServer(path, line(CAP));
		try {
			expect(await callDaemon(path, { op: "status" }, 10_000)).toEqual({ ok: true });
		} finally {
			server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the cap counts bytes, not characters: a multibyte reply over the cap is dropped", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ipc-reply-cap-"));
		const path = join(dir, "s.sock");
		// 3-byte characters: CAP / 3 + 1 of them is more than CAP bytes but fewer than CAP characters.
		const payload = Buffer.from("가".repeat(Math.floor(CAP / 3) + 1));
		expect(payload.byteLength).toBeGreaterThan(CAP);
		const server = floodServer(path, payload);
		try {
			const error = await callDaemon(path, { op: "status" }, 10_000).then(
				() => null,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(IpcNoResponse);
			expect((error as Error).message).toMatch(/ipc response over \d+ bytes/);
		} finally {
			server.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
