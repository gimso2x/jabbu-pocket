/*
 * Reaping the omp process trees a daemon that died unexpectedly left behind. A bot RPC child is this home's by the
 * `OMP_HOST_HOME` mark the daemon put into its environment, never by who its parent is: once the daemon died the
 * orphan was reparented, and nothing else about it says whose it is. One `/proc` snapshot names the targets,
 * SIGTERM goes out to them, and SIGKILL to those that are still the same process once the kill delay has passed.
 */

import { readFileSync } from "node:fs";
import type { ProcSource, ProcStat, SignalSender } from "../core/terminate-tree";

/** Environment variable the daemon puts into every bot RPC child it spawns: the real path of its home. Ownership is judged by it, never by parentage. */
export const HOST_HOME_MARK = "OMP_HOST_HOME";

/** Reads of `/proc/<pid>/cmdline` and `/proc/<pid>/environ`; `undefined` where a read fails (gone, another user's process, no `/proc`). */
export interface ProcDetails {
	cmdline(pid: number): string[] | undefined;
	environ(pid: number): Record<string, string> | undefined;
}

/** `/proc/<pid>/<name>` cut at its `NUL` separators, the empty pieces left out; `undefined` where it cannot be read. */
function procParts(pid: number, name: "cmdline" | "environ"): string[] | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const text = readFileSync(`/proc/${pid}/${name}`, "utf8");
		return text.split("\0").filter((part) => part !== "");
	} catch {
		return undefined; // gone, another user's process, or nothing to read here
	}
}

/**
 * The real `/proc`: Linux only, `undefined` elsewhere and wherever a read fails. `cmdline` has no empty token;
 * `environ` cuts each piece at its first `=`. Never throws.
 */
export const linuxProcDetails: ProcDetails = {
	cmdline: (pid) => procParts(pid, "cmdline"),
	environ: (pid) => {
		const parts = procParts(pid, "environ");
		if (parts === undefined) return undefined;
		const env: Record<string, string> = {};
		for (const part of parts) {
			const eq = part.indexOf("=");
			if (eq > 0) env[part.slice(0, eq)] = part.slice(eq + 1);
		}
		return env;
	},
};

export interface OrphanInput {
	/** What `OMP_HOST_HOME` must equal: another install's omp differs here. */
	homeMark: string;
	daemonPid: number;
	proc: ProcSource;
	details: ProcDetails;
}

/** The orphan trees of one `/proc` snapshot. */
export interface OrphanPlan {
	/** omp RPC children (`--mode rpc` / `rpc-ui`) carrying this home's mark that are not the daemon, its ancestors or its descendants. */
	roots: ProcStat[];
	/** Their descendants by `ppid` in the same snapshot (roots and the daemon's own tree excluded). */
	members: ProcStat[];
	/** omp RPC processes whose mark is another home or unreadable: never targets. */
	unowned: number;
	/** Marked omp RPC processes that are the daemon's (itself, its ancestors, its descendants). */
	liveOwned: number;
}

/** An omp RPC child's argv: the token after a `--mode` token is `rpc` or `rpc-ui`; `--mode=rpc` is not one. */
function isOmpRpc(argv: string[]): boolean {
	return argv.some((token, at) => token === "--mode" && (argv[at + 1] === "rpc" || argv[at + 1] === "rpc-ui"));
}

/**
 * The orphan trees of one `/proc` snapshot. The snapshot is read once; a process's `cmdline` is read before its
 * `environ`, and only an omp RPC child's `environ` is read at all.
 */
export function findOrphans(input: OrphanInput): OrphanPlan {
	const snapshot = input.proc.list();
	const byPid = new Map<number, ProcStat>();
	const kids = new Map<number, ProcStat[]>();
	for (const stat of snapshot) {
		byPid.set(stat.pid, stat);
		const siblings = kids.get(stat.ppid);
		if (siblings === undefined) kids.set(stat.ppid, [stat]);
		else siblings.push(stat);
	}
	// Never targets: the daemon itself, its ancestors up the `ppid` edges, and its descendants down them.
	const excluded = new Set<number>([input.daemonPid]);
	let up = byPid.get(input.daemonPid);
	while (up !== undefined) {
		const parent = byPid.get(up.ppid);
		if (parent === undefined || excluded.has(parent.pid)) break;
		excluded.add(parent.pid);
		up = parent;
	}
	const take = (ppid: number): void => {
		for (const kid of kids.get(ppid) ?? []) {
			if (excluded.has(kid.pid)) continue;
			excluded.add(kid.pid);
			take(kid.pid);
		}
	};
	take(input.daemonPid);

	const roots: ProcStat[] = [];
	const members: ProcStat[] = [];
	let unowned = 0;
	let liveOwned = 0;
	for (const stat of snapshot) {
		if (!isOmpRpc(input.details.cmdline(stat.pid) ?? [])) continue;
		if (input.details.environ(stat.pid)?.[HOST_HOME_MARK] !== input.homeMark) unowned++;
		else if (excluded.has(stat.pid)) liveOwned++;
		else roots.push(stat);
	}
	// Each root's descendants by `ppid`: the roots and the daemon's tree stay out, and a pid is taken once.
	const taken = new Set(roots.map((root) => root.pid));
	const collect = (ppid: number): void => {
		for (const kid of kids.get(ppid) ?? []) {
			if (excluded.has(kid.pid) || taken.has(kid.pid)) continue;
			taken.add(kid.pid);
			members.push(kid);
			collect(kid.pid);
		}
	};
	for (const root of roots) collect(root.pid);
	return { roots, members, unowned, liveOwned };
}

/** A process sent SIGTERM at `termAt`, waiting for its SIGKILL. */
export interface PendingSignal {
	starttime: string;
	termAt: number;
}

export interface ReapContext {
	proc: ProcSource;
	/** `process.kill` when left out. */
	send?: SignalSender;
	now: () => number;
	/** Owned by the caller so the next sweep sees what is still waiting: pid → when it was signalled and its start time then. */
	pending: Map<number, PendingSignal>;
}

export interface ReapReport {
	roots: number;
	members: number;
	termed: number;
	killed: number;
	/** Targets that got no signal: gone meanwhile, a reused pid, or `send` threw for it. */
	skipped: number;
	unowned: number;
	liveOwned: number;
	/** Every process a signal went to, for the log: pid, its start time, the signal. */
	signalled: { pid: number; starttime: string; signal: NodeJS.Signals }[];
}

/**
 * SIGTERM to the plan's roots, then to their members; SIGKILL to what an earlier call signalled and is still the
 * same process once `killAfterMs` has passed since. Nothing waits and the time is read once: a target already
 * waiting for its SIGKILL is skipped, so its wait is never pushed back. A `send` that throws costs its one
 * target a skip, never the sweep.
 */
export function reapOrphans(plan: OrphanPlan, ctx: ReapContext, killAfterMs: number): ReapReport {
	const send: SignalSender = ctx.send ?? ((pid, signal) => process.kill(pid, signal));
	const now = ctx.now();
	const report: ReapReport = {
		roots: plan.roots.length,
		members: plan.members.length,
		termed: 0,
		killed: 0,
		skipped: 0,
		unowned: plan.unowned,
		liveOwned: plan.liveOwned,
		signalled: [],
	};
	for (const target of [...plan.roots, ...plan.members]) {
		if (ctx.pending.has(target.pid)) continue;
		if (ctx.proc.get(target.pid)?.starttime !== target.starttime) {
			report.skipped++; // gone meanwhile, or its pid now is another process's
			continue;
		}
		try {
			send(target.pid, "SIGTERM");
		} catch {
			report.skipped++; // gone between the read and the signal, or not ours to signal
			continue;
		}
		report.termed++;
		report.signalled.push({ pid: target.pid, starttime: target.starttime, signal: "SIGTERM" });
		ctx.pending.set(target.pid, { starttime: target.starttime, termAt: now });
	}
	for (const [pid, entry] of ctx.pending) {
		if (ctx.proc.get(pid)?.starttime !== entry.starttime) {
			ctx.pending.delete(pid); // it ended, or its pid now is another process's
			continue;
		}
		if (now - entry.termAt < killAfterMs) continue;
		try {
			send(pid, "SIGKILL");
			report.killed++;
			report.signalled.push({ pid, starttime: entry.starttime, signal: "SIGKILL" });
		} catch {
			report.skipped++; // gone between the read and the signal, or not ours to signal
		}
		ctx.pending.delete(pid);
	}
	return report;
}
