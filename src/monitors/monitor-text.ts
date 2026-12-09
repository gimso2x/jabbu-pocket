// Monitor display text: what the CLI, the host tool and the dashboard show for a monitor. A leaf module: it
// imports only the secret redactor, so the ledger (at its line limit) can call it with one line.

import { cutCodePointSafe } from "../channel/text";
import { redact } from "../redact";

/** A local path as a display surface may show it: `~/…` and `/…` runs become `<path>`. */
const DISPLAY_PATH_PATTERN = /(?:~\/|\/)[^\s"'`,;:()[\]{}]+/g;

/**
 * A monitor's last check error as a display surface shows it: the first line only, local paths masked,
 * secrets redacted, at most 120 characters. The dashboard's checkError cell uses the same rule.
 */
export function maskCheckErrorMessage(text: string): string {
	return cutCodePointSafe(
		redact((text.split(/\r?\n/, 1)[0] ?? "").trim().replace(DISPLAY_PATH_PATTERN, "<path>")),
		120,
	);
}
