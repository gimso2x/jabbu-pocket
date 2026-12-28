import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { presetCursorKey } from "../src/core/presets";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { dispatchToolOf } from "../src/daemon/daemon-dispatch-tool";
import { openStore, type Store } from "../src/store/db";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";

const ORIGIN = `discord/ch/${CHANNEL}`;

describe("the simple dispatch runs on the conversation's model and thinking", () => {
	let home: TestHome;
	let store: Store;

	beforeEach(() => {
		home = makeHome("jabbu-dispatch-model-");
		store = openStore({ path: join(home.dir, "jabbu.db"), clock: { now: () => 1_000 }, redact: (text) => text });
		store.ensureOrigin(ORIGIN, home.dir);
	});
	afterEach(() => {
		store.close();
		home.remove();
	});

	/** `jabbu_dispatch` of the conversation over a real child that prints its own argv; answers the flags it got. */
	function dispatcher(config: Partial<JabbuConfig>): () => Promise<{ model?: string; thinking?: string }> {
		const omp = join(home.dir, "argv-omp");
		writeFileSync(omp, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 });
		const ctx = {
			options: { config: { homeDir: home.dir, workspaceDir: home.dir, ompExecutable: omp, ...config } },
			store,
			clock: { now: () => 1_000 },
			log: { info() {}, warn() {}, error() {} },
		} as unknown as DaemonContext;
		const tool = dispatchToolOf(ctx, ORIGIN)(async () => "denied");
		return async () => {
			const argv = (await tool.execute({ task: "요약해 줘" }, { signal: new AbortController().signal })).split("\n");
			expect(argv).toContain("요약해 줘");
			const flagValue = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
			const [model, thinking] = [flagValue("--model"), flagValue("--thinking")];
			return { ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) };
		};
	}

	test("a preset's model and thinking, then a `!model` pin set meanwhile, reach the next run's argv", async () => {
		const run = dispatcher({
			model: "fake/config",
			presets: { fast: { model: "fake/preset", thinking: "low" } },
		} as Partial<JabbuConfig>);
		expect(await run()).toEqual({ model: "fake/config" });
		store.setCursor(presetCursorKey(ORIGIN), "fast");
		expect(await run()).toEqual({ model: "fake/preset", thinking: "low" });
		store.setOriginSettings(ORIGIN, { model: "fake/pinned", thinking: "high" });
		expect(await run()).toEqual({ model: "fake/pinned", thinking: "high" });
	});

	test("a conversation without a model gets no flag, as before", async () => {
		expect(await dispatcher({})()).toEqual({});
	});

	test("an agy conversation's model means nothing to `omp -p`: no flag", async () => {
		expect(await dispatcher({ agent: "agy", model: "agy/fake", thinking: "high" } as Partial<JabbuConfig>)()).toEqual(
			{},
		);
		expect(await dispatcher({ model: "agy/fake", thinking: "high" } as Partial<JabbuConfig>)()).toEqual({});
	});
});
