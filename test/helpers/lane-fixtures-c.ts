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
