import { describe, expect, test } from "bun:test";
import { createResilientLogSink } from "../src/daemon/log-sink";

/** A sink over a file that can be made to fail, capturing both the file and the stderr mirror. */
function harness() {
	const file: string[] = [];
	const err: string[] = [];
	let fail = false;
	let failNote = false;
	const sink = createResilientLogSink(
		(line) => {
			if (fail || (failNote && line.startsWith("log_write_recovered"))) throw new Error("disk full");
			file.push(line);
		},
		(line) => {
			err.push(line);
		},
	);
	return {
		file,
		err,
		sink,
		setFail(value: boolean): void {
			fail = value;
		},
		setFailNote(value: boolean): void {
			failNote = value;
		},
	};
}

describe("createResilientLogSink", () => {
	test("the happy path writes every line to the file and the stderr mirror, with no notes", () => {
		const { file, err, sink } = harness();
		sink("a");
		sink("b");
		expect(file).toEqual(["a", "b"]);
		expect(err).toEqual(["a\n", "b\n"]);
	});

	test("a failure episode warns once, drops counted lines, and recovers with the dropped count (r43 F6)", () => {
		const { file, err, sink, setFail } = harness();
		sink("before");
		setFail(true);
		sink("lost-1");
		sink("lost-2");
		sink("lost-3");
		setFail(false);
		sink("after");
		expect(file).toEqual(["before", "log_write_recovered dropped=3", "after"]);
		expect(err.filter((line) => line.startsWith("log_write_failed"))).toHaveLength(1);
		expect(err).toContain("log_write_recovered dropped=3\n");
		expect(err.slice(-1)).toEqual(["after\n"]);
	});

	test("a second failure episode warns again: the flag resets on recovery (r43 F6)", () => {
		const { file, err, sink, setFail } = harness();
		setFail(true);
		sink("lost-1");
		setFail(false);
		sink("back");
		setFail(true);
		sink("lost-2");
		setFail(false);
		sink("back-2");
		expect(file).toEqual(["log_write_recovered dropped=1", "back", "log_write_recovered dropped=1", "back-2"]);
		expect(err.filter((line) => line.startsWith("log_write_failed"))).toHaveLength(2);
	});

	test("a recovery note that itself fails stays failed and counts the note as dropped (r43 F6)", () => {
		const { file, err, sink, setFail, setFailNote } = harness();
		setFail(true);
		sink("lost-1");
		sink("lost-2");
		sink("lost-3");
		setFail(false);
		setFailNote(true);
		sink("probe");
		// The note never landed, so the episode is still open and the note itself is a fourth dropped line.
		expect(file).toEqual([]);
		expect(err.filter((line) => line.startsWith("log_write_failed"))).toHaveLength(1);
		setFailNote(false);
		sink("after");
		expect(file).toEqual(["log_write_recovered dropped=4", "after"]);
	});
});
