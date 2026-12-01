// `jabbu-pocket onboarding [--reset]` CLI 명령.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type CursorStore, ONBOARDING_CURSOR, RESET_STATE, readState, writeState } from "../onboarding/state";
import { isUnreadableDatabase } from "./db-error";
import { hasHomeDatabase } from "./home-config";

export const ONBOARDING_USAGE = `  onboarding [--reset]           show the first-run onboarding state; --reset makes the next conversation a first run again
                                 (also repairs an unreadable state)
`;

/** The cursor table straight on the file: the CLI must not run the daemon store's boot recovery. */
function cursorStore(db: Database): CursorStore {
	return {
		getCursor: (key) =>
			(db.query("SELECT last_ts FROM slack_cursors WHERE cursor_key = ?").get(key) as { last_ts: string } | null)
				?.last_ts,
		setCursor: (key, value) => {
			db.query(
				"INSERT INTO slack_cursors (cursor_key, last_ts, updated_at) VALUES (?, ?, ?) ON CONFLICT(cursor_key) DO UPDATE SET last_ts = excluded.last_ts, updated_at = excluded.updated_at",
			).run(key, value, Date.now());
		},
	};
}

/** `jabbu-pocket onboarding [--reset]` 실행기. */
export function onboardingCommand(args: string[], homeDir: string): number {
	const { values, positionals } = parseArgs({
		args,
		options: { reset: { type: "boolean" }, help: { type: "boolean" } },
		allowPositionals: true,
	});
	// `--help` must not swallow stray arguments or an action flag: `onboarding --reset --help` used to exit 0
	// having reset nothing, and `onboarding --help extra` printed usage for a mistyped command.
	if (positionals.length > 0) {
		process.stderr.write(`onboarding: too many arguments\n${ONBOARDING_USAGE}`);
		return 2;
	}
	if (values.help === true && values.reset === true) {
		process.stderr.write(`onboarding: --help cannot be combined with --reset\n${ONBOARDING_USAGE}`);
		return 2;
	}
	if (values.help === true) {
		process.stdout.write(`usage:\n${ONBOARDING_USAGE}`);
		return 0;
	}
	if (!hasHomeDatabase("onboarding", homeDir)) return 1;
	let db: Database | undefined;
	try {
		db = new Database(join(homeDir, "jabbu.db"), { create: false, strict: true });
		// The repair path runs most plausibly while the daemon is up: wait out its write lock like the other
		// owner-CLI writer (`openDeliveryLedger`), instead of failing the reset as "cannot be opened".
		db.run("PRAGMA busy_timeout = 30000");
		const store = cursorStore(db);
		if (values.reset === true) writeState(store, RESET_STATE);
		const read = readState(store);
		process.stdout.write(
			`${ONBOARDING_CURSOR} ${read.ok ? JSON.stringify(read.state) : "unreadable (running); repair with --reset"}\n`,
		);
		return 0;
	} catch (error) {
		if (!isUnreadableDatabase(error)) throw error;
		process.stderr.write(`onboarding: jabbu.db cannot be opened: ${error.message}\n`);
		return 1;
	} finally {
		db?.close();
	}
}
