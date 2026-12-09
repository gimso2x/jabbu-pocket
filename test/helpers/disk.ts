import { Daemon } from "../../src/daemon/daemon";
import type { DaemonOptions } from "../../src/daemon/daemon-types";
import { ROOMY_STATFS } from "../../src/ops/test-host-hooks";
import { IDLE_HOST_LOAD } from "../../src/turn/host-resources";

export { ROOMY_STATFS };

type TestDaemonOverrides = Omit<DaemonOptions, "ompVersion" | "bootId"> &
	Partial<Pick<DaemonOptions, "ompVersion" | "bootId">>;

/**
 * `DaemonOptions` for `new Daemon(...)` in tests. The defaults below are all of them; explicit options override:
 * - `hostLoad: IDLE_HOST_LOAD` and `statfs: ROOMY_STATFS`: the gates read a calm, roomy host instead of this machine.
 * - `ompVersion: "omp-test 0"` and `bootId: "boot"`: a test that asserts another version or boot id passes its own.
 * Everything else (sweep cadences, `clock`, `log`, `driverFactory`, ...) has no default here: pass what the test depends on.
 */
export function testDaemonOptions(over: TestDaemonOverrides): DaemonOptions {
	return { hostLoad: IDLE_HOST_LOAD, statfs: ROOMY_STATFS, ompVersion: "omp-test 0", bootId: "boot", ...over };
}

/** `new Daemon(testDaemonOptions(over))`: same defaults, so a test passes only what it depends on. */
export function testDaemon(over: TestDaemonOverrides): Daemon {
	return new Daemon(testDaemonOptions(over));
}
