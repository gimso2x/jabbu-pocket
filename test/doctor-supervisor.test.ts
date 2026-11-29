import { describe, expect, test } from "bun:test";
import { checkSupervisor } from "../src/daemon/doctor-supervisor";
import type { RunResult } from "../src/ops/run-types";

const REPO = "/r/jabbu";
const HOME = "/h/.jabbu";

interface Host {
	session: boolean;
	unitHome: string | undefined;
	inactiveTimers: string[];
}

/** One run of `checkSupervisor` against a fake systemctl; returns the warn lines `name: detail`. */
async function warnings(host: Host, unit = "jabbu"): Promise<string[]> {
	const out = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "" });
	const run = async (cmd: string[]): Promise<RunResult> => {
		if (cmd[2] === "show-environment") return out("", host.session ? 0 : 1);
		if (cmd[2] === "list-units")
			return out(host.unitHome === undefined ? "" : `${unit}.service loaded active running x\n`);
		if (cmd[2] === "show")
			return out(
				[
					`ExecStart={ path=/b/bun ; argv[]=/b/bun ${REPO}/src/main.ts daemon ; ignore_errors=no }`,
					`Environment=PATH=/b JABBU_HOME=${host.unitHome}`,
					"ActiveEnterTimestamp=@0",
					`Id=${unit}.service`,
				].join("\n"),
			);
		if (cmd[2] === "is-active")
			return host.inactiveTimers.includes(cmd[3] ?? "") ? out("inactive\n", 3) : out("active\n");
		throw new Error(`unexpected command ${cmd.join(" ")}`);
	};
	const lines: string[] = [];
	await checkSupervisor(
		{ run, pathEnv: "/usr/bin", homeDir: HOME, repoDir: REPO, defaultHome: "/h/.jabbu" },
		(name, detail) => lines.push(`${name}: ${detail}`),
	);
	return lines;
}

describe("checkSupervisor", () => {
	test("no systemd user session: one supervisor warning", async () => {
		const lines = await warnings({ session: false, unitHome: undefined, inactiveTimers: [] });
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("supervisor: no systemd user session");
	});

	test("a session but no unit for this home: one supervisor warning", async () => {
		const lines = await warnings({ session: true, unitHome: undefined, inactiveTimers: [] });
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("supervisor: no active systemd user unit");
	});

	test("the unit and both timers active: no warning", async () => {
		expect(await warnings({ session: true, unitHome: HOME, inactiveTimers: [] })).toEqual([]);
	});

	test("only the gc timer inactive: one timers warning naming it", async () => {
		const lines = await warnings({ session: true, unitHome: HOME, inactiveTimers: ["jabbu-gc.timer"] });
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("timers: jabbu-gc.timer inactive");
	});

	test("an instance's gc timer carries the instance name", async () => {
		const lines = await warnings({ session: true, unitHome: HOME, inactiveTimers: ["jabbu-x-gc.timer"] }, "jabbu-x");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith("timers: jabbu-x-gc.timer inactive");
	});
});
