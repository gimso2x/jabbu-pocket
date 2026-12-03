/**
 * The daemon's log-file sink, resilient to a full or unwritable disk: a failed write drops the line (counted)
 * instead of killing the daemon, warns `log_write_failed` once per episode, and when writes succeed again emits one
 * `log_write_recovered dropped=<n>` line into the file before the line that proved the recovery — so `jabbu.log`
 * never has an unexplained multi-hour gap. Every line is also mirrored to stderr (the journal), as before.
 */
export function createResilientLogSink(
	logFile: (line: string) => void,
	writeStderr: (line: string) => void = (line) => {
		process.stderr.write(line);
	},
): (line: string) => void {
	let failed = false;
	let dropped = 0;
	return (line) => {
		try {
			if (failed) {
				const lost = dropped;
				const note = `log_write_recovered dropped=${lost}`;
				logFile(note);
				failed = false;
				dropped = 0;
				writeStderr(`${note}\n`);
			}
			logFile(line);
		} catch (error) {
			// The file is gone or full: keep the daemon alive on stderr and say so once per episode. A recovery
			// note that itself fails counts as a dropped line, so the next recovery reports it too.
			if (!failed) writeStderr(`log_write_failed: ${String(error)}\n`);
			failed = true;
			dropped += 1;
		}
		writeStderr(`${line}\n`);
	};
}
