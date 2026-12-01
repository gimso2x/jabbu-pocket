import { expect, test } from "bun:test";
import { keepTail, readTail } from "../src/omp/agy-stderr-tail";

async function* chunks(...parts: number[][]): AsyncGenerator<Uint8Array> {
	for (const part of parts) yield Uint8Array.from(part);
}

const read = async (limit: number, ...parts: number[][]): Promise<string> => {
	const owner = { stderr: "" };
	await readTail(chunks(...parts), owner, limit);
	return owner.stderr;
};

const EMOJI = [0xf0, 0x9f, 0x98, 0x80]; // U+1F600, one surrogate pair

test("readTail decodes a character split across chunks whole", async () => {
	expect(await read(100, [0x41, 0xf0, 0x9f], [0x98, 0x80, 0x42])).toBe("A😀B");
	expect(await read(100, [0xf0], [0x9f], [0x98], [0x80])).toBe("😀");
});

test("readTail flushes an incomplete sequence at EOF to U+FFFD, like one-shot decoding", async () => {
	expect(await read(100, [0x41, 0xf0, 0x9f])).toBe("A\uFFFD");
	expect(await read(100, [0x41, 0xf0, 0x9f])).toBe(new TextDecoder().decode(Uint8Array.from([0x41, 0xf0, 0x9f])));
});

test("readTail with no output leaves stderr empty", async () => {
	expect(await read(100)).toBe("");
	expect(await read(100, [])).toBe("");
});

test("readTail's rolling window never starts on an orphaned low half, across appends", async () => {
	const owner = { stderr: "" };
	const seen: string[] = [];
	async function* feed(): AsyncGenerator<Uint8Array> {
		// 3 + pair + 7 units, limit 8: the third append cuts the window exactly between the pair's halves.
		for (const part of [new Array<number>(3).fill(0x42), EMOJI, new Array<number>(7).fill(0x42)]) {
			yield Uint8Array.from(part);
			await Promise.resolve();
			seen.push(owner.stderr);
		}
	}
	await readTail(feed(), owner, 8);
	expect(seen[1]).toBe("BBB😀");
	expect(owner.stderr).toBe("BBBBBBB");
	for (const tail of [...seen, owner.stderr]) expect(tail).not.toMatch(/^[\uDC00-\uDFFF]/);
});

test("keepTail keeps a whole pair when the cut lands before it and drops only the orphaned half when it lands inside", () => {
	expect(keepTail("AAA😀BB", 4)).toBe("😀BB");
	expect(keepTail("AAA😀BB", 3)).toBe("BB");
	expect(keepTail("AB", 5)).toBe("AB");
	expect(keepTail("", 5)).toBe("");
});
