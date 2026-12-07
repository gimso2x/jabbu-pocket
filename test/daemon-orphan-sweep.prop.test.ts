import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { hostHomeMark, withHostMark } from "../src/daemon/daemon-orphan-sweep";
import { HOST_HOME_MARK } from "../src/ops/orphan-reaper";
import { assertProp } from "./helpers/prop";

describe("withHostMark properties (r59 F1)", () => {
	const home = mkdtempSync(join(tmpdir(), "jabbu-with-host-mark-"));
	afterAll(() => rmSync(home, { recursive: true, force: true }));

	test("the wrapped env always carries this home's mark and keeps the builder's keys", () => {
		assertProp(
			fc.property(
				fc.option(fc.string({ minLength: 1, maxLength: 12 }), { nil: undefined }),
				fc.dictionary(fc.string({ minLength: 1, maxLength: 12 }), fc.string({ maxLength: 20 })),
				fc.dictionary(
					fc.string({ minLength: 1, maxLength: 12 }),
					fc.oneof(fc.string({ maxLength: 20 }), fc.constant(undefined)),
				),
				(profile, extra, base) => {
					const wrapped = withHostMark(
						(p, b) => ({
							env: { ...extra, ...(p === undefined ? {} : { PROFILE: p }) },
							...(p === undefined ? {} : { baseEnv: b }),
						}),
						home,
					)(profile, base);
					expect(wrapped.env[HOST_HOME_MARK]).toBe(hostHomeMark(home));
					expect(wrapped.env[HOST_HOME_MARK]).toBe(realpathSync(home));
					for (const [key, value] of Object.entries(extra)) {
						if (key === HOST_HOME_MARK) continue; // the mark overwrites a builder-set one
						expect(wrapped.env[key]).toBe(value);
					}
					if (profile !== undefined) expect(wrapped.baseEnv).toEqual(base);
					else expect(wrapped.baseEnv).toBeUndefined();
				},
			),
		);
	});
});
