/** Bigram Dice at or above which `turnAnswerParts` lets a later answer replace the one before it (the later one is sent). */
const NEAR_DUPLICATE_DICE = 0.9;

/** Whether two answers are the same up to whitespace or a small edit. */
export function nearlySame(a: string, b: string): boolean {
	const [x, y] = [a, b].map((t) => t.replace(/\s+/g, " ").trim()) as [string, string];
	if (x === y) return true;
	if (x.length < 2 || y.length < 2) return false;
	const left = new Map<string, number>();
	for (let i = 0; i < x.length - 1; i++) left.set(x.slice(i, i + 2), (left.get(x.slice(i, i + 2)) ?? 0) + 1);
	let shared = 0;
	for (let i = 0; i < y.length - 1; i++) {
		const gram = y.slice(i, i + 2);
		if ((left.get(gram) ?? 0) > 0 && ++shared) left.set(gram, (left.get(gram) ?? 0) - 1);
	}
	return (2 * shared) / (x.length + y.length - 2) >= NEAR_DUPLICATE_DICE;
}
