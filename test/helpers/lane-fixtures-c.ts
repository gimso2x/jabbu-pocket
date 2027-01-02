import { execFileSync } from "node:child_process";
import { join } from "node:path";

/** A socket server at `<homeDir>/jabbu.sock` answering every request with `reply` as one JSON line. */
export function fakeDaemon(homeDir: string, reply: unknown) {
	return Bun.listen({
		unix: join(homeDir, "jabbu.sock"),
		socket: {
			data(socket) {
				socket.write(`${JSON.stringify(reply)}\n`);
			},
		},
	});
}

/** Runs git in `cwd` with the test identity and an isolated environment. */
export const gitExec = (cwd: string, ...args: string[]): string =>
	execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], {
		cwd,
		encoding: "utf8",
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
	}).trim();
