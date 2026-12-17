import { afterEach } from "bun:test";
import type { Server } from "bun";
import { type DashboardServerOptions, startDashboardServer } from "../../src/dashboard/server";

/** A running loopback dashboard server and its `http://127.0.0.1:<port>` origin. */
interface LiveDashboard {
	server: Server<undefined>;
	base: string;
}

/**
 * Call once inside a `describe` (or at the top of a file): `const serve = useDashboardServers();`.
 * `serve(options)` starts a dashboard on a free loopback port; every server it started is stopped after each test.
 */
export function useDashboardServers(): (options: Omit<DashboardServerOptions, "port" | "hostname">) => LiveDashboard {
	const started: Server<undefined>[] = [];
	afterEach(() => {
		for (const server of started.splice(0)) server.stop(true);
	});
	return (options) => {
		const server = startDashboardServer({ port: 0, hostname: "127.0.0.1", ...options });
		started.push(server);
		return { server, base: `http://127.0.0.1:${server.port}` };
	};
}
