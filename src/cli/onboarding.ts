// `jabbu-pocket onboarding [--reset]` CLI 명령.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { type CursorStore, ONBOARDING_CURSOR, RESET_STATE, readState, writeState } from "../onboarding/state";
import { command, out, parseUpTo, unreadableDatabase, usageError } from "./command";
import { hasHomeDatabase } from "./home-config";
import { ONBOARDING_USAGE } from "./usage";

/** The cursor table straight on the file: the CLI must not run the daemon store's boot recovery. */
function cursorStore(db: Database): CursorStore {
	return {
		getCursor: (key) =>
			db.query<{ last_ts: string }, [string]>("SELECT last_ts FROM slack_cursors WHERE cursor_key = ?").get(key)
				?.last_ts,
		setCursor: (key, value) => {
			db.query(
				"INSERT INTO slack_cursors (cursor_key, last_ts, updated_at) VALUES (?, ?, ?) ON CONFLICT(cursor_key) DO UPDATE SET last_ts = excluded.last_ts, updated_at = excluded.updated_at",
			).run(key, value, Date.now());
		},
	};
}

/** `jabbu-pocket onboarding [--reset]` 실행기. */
export const onboardingCommand = command((args: string[], homeDir: string) => {
	// `--help` must not swallow stray arguments or an action flag: `onboarding --reset --help` used to exit 0
	// having reset nothing, and `onboarding --help extra` printed usage for a mistyped command.
	const options = { reset: { type: "boolean" }, help: { type: "boolean" } } as const;
	const { reset, help } = parseUpTo(0, "onboarding", args, options, ONBOARDING_USAGE).values;
	if (help === true && reset === true)
		usageError("onboarding: --help cannot be combined with --reset", ONBOARDING_USAGE);
	if (help === true) {
		process.stdout.write(`usage:\n${ONBOARDING_USAGE}`);
		return 0;
	}
	if (!hasHomeDatabase("onboarding", homeDir)) return 1;
	using db = new Database(join(homeDir, "jabbu.db"), { create: false, strict: true });
	// The repair path runs most plausibly while the daemon is up: wait out its write lock like the other
	// owner-CLI writer (`openDeliveryLedger`), instead of failing the reset as "cannot be opened".
	db.run("PRAGMA busy_timeout = 30000");
	const store = cursorStore(db);
	if (reset === true) writeState(store, RESET_STATE);
	const read = readState(store);
	out(`${ONBOARDING_CURSOR} ${read.ok ? JSON.stringify(read.state) : "unreadable (running); repair with --reset"}`);
	return 0;
}, unreadableDatabase("onboarding"));
