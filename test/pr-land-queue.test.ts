import { describe, expect, test } from "bun:test";
import { runPrLandSerialized } from "../src/lanes/pr-land-queue";

/** A gate that stays shut until `release()` is called. */
function gate(): { closed: Promise<void>; release: () => void } {
	let release!: () => void;
	const closed = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { closed, release };
}

describe("runPrLandSerialized (r55 F2)", () => {
	test("landings of the same repo run one after another", async () => {
		const order: string[] = [];
		const first = gate();
		const a = runPrLandSerialized("repo-same", async () => {
			order.push("a-start");
			await first.closed;
			order.push("a-end");
		});
		const b = runPrLandSerialized("repo-same", async () => {
			order.push("b-start");
		});
		// Let the queued work settle: `a` started, `b` is still queued behind it.
		await Promise.resolve();
		await Promise.resolve();
		expect(order).toEqual(["a-start"]);
		first.release();
		await Promise.all([a, b]);
		expect(order).toEqual(["a-start", "a-end", "b-start"]);
	});

	test("landings of different repos run together", async () => {
		const order: string[] = [];
		const first = gate();
		const second = gate();
		const a = runPrLandSerialized("repo-one", async () => {
			order.push("a-start");
			await first.closed;
		});
		const b = runPrLandSerialized("repo-two", async () => {
			order.push("b-start");
			await second.closed;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(order).toEqual(["a-start", "b-start"]);
		first.release();
		second.release();
		await Promise.all([a, b]);
	});

	test("a throwing run does not poison the queue", async () => {
		const failing = runPrLandSerialized("repo-poison", async () => {
			throw new Error("boom");
		});
		await expect(failing).rejects.toThrow("boom");
		const ran: string[] = [];
		await runPrLandSerialized("repo-poison", async () => {
			ran.push("after");
		});
		expect(ran).toEqual(["after"]);
	});
});
