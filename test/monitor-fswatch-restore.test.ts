import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { WATCH_RETRY_MS } from "../src/monitors/fs-watch";
import { scanModifiedSince, WATCH_RESTORE_MAX_ENTRIES } from "../src/monitors/fs-watch-restore";
import { MonitorScheduler } from "../src/monitors/scheduler";
import { ChangeBatch, type WatchStarter } from "../src/monitors/watch-batch";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);

type FakeWatch = { root: string; onChange: (rel: string) => void; onError: (err: unknown) => void; closed: boolean };

let dir: string;
let userHome: string;
let botHome: string;
let proj: string;
let clock: FakeClock;
let store: Store;
let logLines: string[];
let routed: InboundRecord[];
let watches: FakeWatch[];
let failStart: string | undefined;
let protectedPaths: string[];
let restoreScanLimit: number | undefined;

const starter: WatchStarter = (root, onChange, onError) => {
	if (failStart !== undefined) throw new Error(failStart);
	const w: FakeWatch = { root, onChange, onError, closed: false };
	watches.push(w);
	return {
		close() {
			w.closed = true;
		},
	};
};

function makeScheduler(): MonitorScheduler {
	const log = createLogger({ sink: (line) => logLines.push(line), clock, redact });
	const limit = restoreScanLimit;
	return new MonitorScheduler({
		store,
		router: {
			route: async (record) => {
				routed.push(record);
			},
			newEpochIfIdle: async () => false,
		},
		clock,
		monoNow: clock.monoNow,
		log,
		scriptsRoot: join(botHome, "scripts"),
		workspaceDir: join(botHome, "workspace"),
		homeDir: botHome,
		watch: {
			userHome,
			protectedPaths: () => protectedPaths,
			starter,
			...(limit === undefined
				? {}
				: {
						// Stand in for WATCH_RESTORE_MAX_ENTRIES: the real scan, capped small.
						restoreScan: async (root, sinceMs, paths, _limit, resume) =>
							scanModifiedSince(root, sinceMs, paths, limit, resume),
					}),
		},
	});
}

function setMtime(path: string, ms: number): void {
	const sec = ms / 1000;
	utimesSync(path, sec, sec);
}

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-fswatch-restore-")));
	userHome = join(dir, "user");
	botHome = join(userHome, "bot");
	proj = join(userHome, "proj");
	for (const p of [join(botHome, "scripts"), join(botHome, "workspace"), proj]) mkdirSync(p, { recursive: true });
	clock = new FakeClock(T0, 0);
	logLines = [];
	routed = [];
	watches = [];
	failStart = undefined;
	protectedPaths = [];
	restoreScanLimit = undefined;
	store = openStore({ timezone: "UTC", path: join(botHome, "jabbu.db"), clock, redact });
	store.setOwnerHome({ platform: "discord", conversationId: "100000000000000001" });
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("scanModifiedSince unit", () => {
	test("collects files/subdirs strictly newer than sinceMs (integer ms) and skips symlinks, .git, node_modules, protectedPaths", async () => {
		const oldFile = join(proj, "old.txt");
		const exactMsFile = join(proj, "exact.txt");
		const newFile = join(proj, "new.txt");
		const subDir = join(proj, "sub");
		const nestedNew = join(subDir, "nested.txt");
		const gitDir = join(proj, ".git");
		const nmDir = join(proj, "node_modules");
		const secretDir = join(proj, "secret");
		const linkTarget = join(userHome, "outside.txt");

		for (const d of [subDir, gitDir, nmDir, secretDir]) mkdirSync(d, { recursive: true });
		writeFileSync(oldFile, "old");
		writeFileSync(exactMsFile, "exact");
		writeFileSync(newFile, "new");
		writeFileSync(nestedNew, "nested");
		writeFileSync(join(gitDir, "HEAD"), "ref");
		writeFileSync(join(nmDir, "pkg.js"), "js");
		writeFileSync(join(secretDir, "k.txt"), "k");
		writeFileSync(linkTarget, "out");
		symlinkSync(linkTarget, join(proj, "link.txt"));

		setMtime(oldFile, T0 - 1000);
		// Same integer ms with fractional part (T0 + 0.8ms) must NOT trigger when sinceMs === T0
		setMtime(exactMsFile, T0 + 0.8);
		setMtime(newFile, T0 + 500);
		setMtime(nestedNew, T0 + 1000);
		setMtime(subDir, T0 - 500);
		setMtime(join(gitDir, "HEAD"), T0 + 2000);
		setMtime(join(nmDir, "pkg.js"), T0 + 2000);
		setMtime(join(secretDir, "k.txt"), T0 + 2000);

		const res = await scanModifiedSince(proj, T0, [secretDir]);
		expect(res.capped).toBe(false);
		expect(res.paths.sort()).toEqual(["new.txt", "sub/nested.txt"]);
	});

	test("stops at limit and returns capped: true (both with matches and with 0 matches)", async () => {
		for (let i = 0; i < 6; i++) {
			const f = join(proj, `f${i}.txt`);
			writeFileSync(f, "x");
			setMtime(f, T0 + 1000);
		}
		const withHits = await scanModifiedSince(proj, T0, [], 3);
		expect(withHits.capped).toBe(true);
		expect(withHits.paths.length).toBe(3);
		const noHits = await scanModifiedSince(proj, T0 + 5000, [], 3);
		expect(noHits.capped).toBe(true);
		expect(noHits.paths).toEqual([]);
	});

	test("resumeAfter continues past the frontier without recounting visited entries", async () => {
		for (const name of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) {
			const f = join(proj, name);
			writeFileSync(f, "x");
			setMtime(f, T0 + 1000);
		}
		const first = await scanModifiedSince(proj, T0, [], 3);
		expect(first).toEqual({ paths: ["a.txt", "b.txt", "c.txt"], capped: true, frontier: "c.txt" });
		// A file created after the first scan ran, sorting before the frontier, is still reported;
		// the files the first scan already reported are not reported again.
		const outage = join(proj, "0.txt");
		writeFileSync(outage, "x");
		setMtime(outage, T0 + 3000);
		const second = await scanModifiedSince(proj, T0, [], 3, { after: "c.txt", scannedAt: T0 + 2000 });
		expect(second).toEqual({ paths: ["0.txt", "d.txt", "e.txt"], capped: false });
	});

	test("resumeAfter descends into a directory that holds the frontier and skips fully-visited ones", async () => {
		const aDir = join(proj, "a");
		const bDir = join(proj, "b");
		mkdirSync(aDir, { recursive: true });
		mkdirSync(bDir, { recursive: true });
		for (const f of [join(aDir, "f1.txt"), join(aDir, "f2.txt"), join(bDir, "f1.txt"), join(proj, "top.txt")]) {
			writeFileSync(f, "x");
			setMtime(f, T0 + 1000);
		}
		setMtime(aDir, T0 + 1000);
		setMtime(bDir, T0 + 1000);
		// Sorted walk order visits the root's entries first, so the first scan caps there.
		const first = await scanModifiedSince(proj, T0, [], 3);
		expect(first).toEqual({ paths: ["a", "b", "top.txt"], capped: true, frontier: "top.txt" });
		const second = await scanModifiedSince(proj, T0, [], 3, { after: "top.txt", scannedAt: T0 + 2000 });
		expect(second).toEqual({ paths: ["a/f1.txt", "a/f2.txt", "b/f1.txt"], capped: false });
	});

	test("ChangeBatch.markRestoreCapped appends cap note once and clears on take()", () => {
		const batch = new ChangeBatch({ debounceMs: 1000, monoNow: () => 0 });
		batch.add("a.txt");
		batch.markRestoreCapped();
		expect(batch.take()).toBe("a.txt\n… (restore scan capped at 20000 entries)");
		batch.add("b.txt");
		expect(batch.take()).toBe("b.txt");
	});

	test("ChangeBatch strips .. segments and a capped scan with no paths is ready with the note alone", () => {
		const batch = new ChangeBatch({ debounceMs: 1000, monoNow: () => 0 });
		batch.add("../outside.txt");
		batch.add("sub/../../evil.txt");
		batch.add("ok.txt");
		expect(batch.take()).toBe("outside.txt\nsub/evil.txt\nok.txt");
		const empty = new ChangeBatch({ debounceMs: 1000, monoNow: () => 0 });
		expect(empty.ready()).toBe(false);
		empty.markRestoreCapped();
		expect(empty.ready()).toBe(true);
		expect(empty.take()).toBe("… (restore scan capped at 20000 entries)");
		expect(empty.ready()).toBe(false);
	});

	test("scan returns nothing when the root itself is a symlink", async () => {
		const target = join(dir, "outside-root");
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, "evil.txt"), "evil");
		setMtime(join(target, "evil.txt"), T0 + 1000);
		const linkRoot = join(proj, "linkroot");
		symlinkSync(target, linkRoot);
		const res = await scanModifiedSince(linkRoot, T0, []);
		expect(res).toEqual({ paths: [], capped: false });
	});

	test("scan skips a directory swapped to a symlink mid-scan and never returns outside paths", async () => {
		const big = join(proj, "big");
		mkdirSync(big, { recursive: true });
		const outside = join(dir, "outside");
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "evil.txt"), "evil");
		setMtime(join(outside, "evil.txt"), T0 + 1000);
		const victims: string[] = [];
		for (let i = 0; i < 2000; i++) {
			const v = join(big, `victim${i}`);
			mkdirSync(v, { recursive: true });
			const old = join(v, "old.txt");
			writeFileSync(old, "old");
			setMtime(old, T0 - 1000);
			setMtime(v, T0 - 1000);
			victims.push(v);
		}
		setMtime(big, T0 - 1000);
		writeFileSync(join(proj, "good.txt"), "good");
		setMtime(join(proj, "good.txt"), T0 + 1000);
		// Swap every victim to a symlink to the outside tree while the scan is still walking `big` (the
		// scan yields per lstat, so a timer fires mid-loop): victims already pushed are re-validated on pop.
		// A pure microtask yield would run entirely before the scan's first I/O completes and prove nothing.
		const swap = (async () => {
			// sleep-ok: the swap must land while the scan is walking `big`, not before it starts
			await new Promise((resolve) => setTimeout(resolve, 10));
			for (const v of victims) {
				rmSync(v, { recursive: true, force: true });
				symlinkSync(outside, v);
			}
		})();
		const res = await scanModifiedSince(proj, T0, []);
		await swap;
		expect(res.capped).toBe(false);
		// The swap rewrites `big`'s entries, so `big` itself is genuinely modified when the swap lands before the
		// scan lstats it (a loaded runner); nothing under it, and nothing outside the root, may ever be returned.
		expect(res.paths.filter((p) => p !== "big")).toEqual(["good.txt"]);
		expect(res.paths.some((p) => p.startsWith("big/") || p.includes("..") || p.includes("evil"))).toBe(false);
	});
});

describe("WatchSet restart mtime restore (AC-3)", () => {
	test("restores files modified after cursorAt/lastSlotAt on start and does not double-fire on immediate restart", async () => {
		const row = store.monitors.addMonitor({
			name: "fs-restore",
			trigger: { kind: "fswatch", root: proj, debounceMs: 5000 },
			instruction: "감시",
			overlap: "queue",
			enabled: true,
			deliver: "verbatim",
		});
		const changed = join(proj, "offline.txt");
		writeFileSync(changed, "hello");
		setMtime(changed, T0 + 2000);

		clock.advance(3000);
		const sched1 = makeScheduler();
		await sched1.tick();
		await sched1.idle();
		expect(store.monitors.listSlots(row.id)).toHaveLength(0);

		clock.advance(5000);
		await sched1.tick();
		await sched1.idle();
		const slots1 = store.monitors.listSlots(row.id);
		expect(slots1).toHaveLength(1);
		const ev1 = store.monitors.listEvents({ monitorId: row.id })[0];
		expect(ev1?.payload).toBe("offline.txt");
		sched1.stop();

		clock.advance(1000);
		const sched2 = makeScheduler();
		await sched2.tick();
		await sched2.idle();
		clock.advance(10_000);
		await sched2.tick();
		await sched2.idle();
		expect(store.monitors.listSlots(row.id)).toHaveLength(1);
		sched2.stop();
	});

	test("retries restore after initial start failure", async () => {
		const row = store.monitors.addMonitor({
			name: "fs-retry",
			trigger: { kind: "fswatch", root: proj, debounceMs: 5000 },
			instruction: "감시",
			overlap: "queue",
			enabled: true,
			deliver: "verbatim",
		});
		const f = join(proj, "after-fail.txt");
		writeFileSync(f, "v1");
		setMtime(f, T0 + 1000);

		failStart = "EMFILE";
		const sched = makeScheduler();
		await sched.tick();
		await sched.idle();
		expect(store.monitors.listSlots(row.id)).toHaveLength(0);

		failStart = undefined;
		clock.advance(WATCH_RETRY_MS + 1000);
		await sched.tick();
		await sched.idle();
		clock.advance(5000);
		await sched.tick();
		await sched.idle();
		expect(store.monitors.listSlots(row.id)).toHaveLength(1);
		expect(store.monitors.listEvents({ monitorId: row.id })[0]?.payload).toBe("after-fail.txt");
		sched.stop();
	});

	test("capped restore with no matches fires the cap note alone and rescans after a watch failure", async () => {
		// Push the fake clock past real file mtimes so no file matches: cursorAt is the creation wall time.
		clock.advance(200 * 24 * 3_600_000);
		const row = store.monitors.addMonitor({
			name: "fs-capped-empty",
			trigger: { kind: "fswatch", root: proj, debounceMs: 5000 },
			instruction: "감시",
			overlap: "queue",
			enabled: true,
			deliver: "verbatim",
		});
		for (let i = 0; i < WATCH_RESTORE_MAX_ENTRIES + 1; i++) writeFileSync(join(proj, `f${i}.txt`), "x");

		const sched = makeScheduler();
		await sched.tick();
		await sched.idle();
		clock.advance(5000);
		await sched.tick();
		await sched.idle();
		const first = store.monitors.listEvents({ monitorId: row.id });
		expect(first).toHaveLength(1);
		expect(first[0]?.payload).toBe("… (restore scan capped at 20000 entries)");

		// A watch failure restarts the watch; the resumed scan covers the rest of the tree (one file left) and
		// finds nothing, so it clears the progress and fires no second cap note.
		watches[0]?.onError(new Error("boom"));
		clock.advance(WATCH_RETRY_MS + 1000);
		await sched.tick();
		await sched.idle();
		clock.advance(5000);
		await sched.tick();
		await sched.idle();
		const second = store.monitors.listEvents({ monitorId: row.id });
		expect(second).toHaveLength(1);
		expect(store.monitors.getRestoreState(row.id)).toBeNull();
		sched.stop();
		// 20001 files: remove them here, under this test's bound, so the shared afterEach stays light.
		rmSync(proj, { recursive: true, force: true });
	}, 30_000);

	test("capped restore with matches in the tail reports the tail on the next watch restart (r70 F4)", async () => {
		restoreScanLimit = 3;
		const row = store.monitors.addMonitor({
			name: "fs-capped-tail",
			trigger: { kind: "fswatch", root: proj, debounceMs: 5000 },
			instruction: "감시",
			overlap: "queue",
			enabled: true,
			deliver: "verbatim",
		});
		for (const name of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) {
			const f = join(proj, name);
			writeFileSync(f, "x");
			setMtime(f, T0 + 2000);
		}
		const sched = makeScheduler();
		clock.advance(3000);
		await sched.tick();
		await sched.idle();
		expect(store.monitors.listSlots(row.id)).toHaveLength(0);
		clock.advance(5000);
		await sched.tick();
		await sched.idle();
		const first = store.monitors.listEvents({ monitorId: row.id });
		expect(first).toHaveLength(1);
		expect(first[0]?.payload?.endsWith("… (restore scan capped at 20000 entries)")).toBe(true);
		expect(first[0]?.payload?.split("\n")).toHaveLength(4);

		// A file created while the watch is down, sorting before the frontier, must still be reported.
		const outage = join(proj, "0.txt");
		writeFileSync(outage, "x");
		setMtime(outage, T0 + 10_000);
		watches[0]?.onError(new Error("boom"));
		clock.advance(WATCH_RETRY_MS + 1000);
		await sched.tick();
		await sched.idle();
		clock.advance(5000);
		await sched.tick();
		await sched.idle();
		const second = store.monitors.listEvents({ monitorId: row.id });
		expect(second).toHaveLength(2);
		// The tail (d, e) plus the outage file (0) — the already-reported head (a, b, c) is not reported again.
		expect(second[1]?.payload).toBe("0.txt\nd.txt\ne.txt");

		// A further restart reports no file again: the tail was reported once. The scan still caps (the tree
		// holds more entries than the seam limit), so it re-fires only its cap note.
		watches[1]?.onError(new Error("boom"));
		clock.advance(WATCH_RETRY_MS + 1000);
		await sched.tick();
		await sched.idle();
		clock.advance(5000);
		await sched.tick();
		await sched.idle();
		const third = store.monitors.listEvents({ monitorId: row.id });
		expect(third).toHaveLength(3);
		expect(third[2]?.payload).toBe("… (restore scan capped at 20000 entries)");
		sched.stop();
	});

	test("capped restore survives a daemon restart: the new scheduler resumes past the frontier (r70 F4)", async () => {
		restoreScanLimit = 3;
		const row = store.monitors.addMonitor({
			name: "fs-capped-daemon",
			trigger: { kind: "fswatch", root: proj, debounceMs: 5000 },
			instruction: "감시",
			overlap: "queue",
			enabled: true,
			deliver: "verbatim",
		});
		for (const name of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) {
			const f = join(proj, name);
			writeFileSync(f, "x");
			setMtime(f, T0 + 2000);
		}
		const sched1 = makeScheduler();
		clock.advance(3000);
		await sched1.tick();
		await sched1.idle();
		clock.advance(5000);
		await sched1.tick();
		await sched1.idle();
		expect(store.monitors.listEvents({ monitorId: row.id })).toHaveLength(1);
		sched1.stop();

		const sched2 = makeScheduler();
		await sched2.tick();
		await sched2.idle();
		clock.advance(5000);
		await sched2.tick();
		await sched2.idle();
		const events = store.monitors.listEvents({ monitorId: row.id });
		expect(events).toHaveLength(2);
		expect(events[1]?.payload).toBe("d.txt\ne.txt");
		sched2.stop();
	});

	test("exports WATCH_RESTORE_MAX_ENTRIES as 20000", () => {
		expect(WATCH_RESTORE_MAX_ENTRIES).toBe(20_000);
	});
});
