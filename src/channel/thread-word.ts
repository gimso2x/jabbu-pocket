/** The state a thread's name shows in front of the title. The stored value stays the word; only the mark is displayed. */
export type ThreadWord = "working" | "waiting" | "done";

/**
 * How each state looks at the head of a thread name. `legacy` is the text mark used up to 0.2.53: never written any
 * more, but still read, so an old thread moves to the icon at its next state change.
 */
const MARKS: Readonly<Record<ThreadWord, { icon: string; legacy: string }>> = {
	working: { icon: "🔄 ", legacy: "[working] " },
	waiting: { icon: "⏳ ", legacy: "[waiting] " },
	done: { icon: "✅ ", legacy: "[done] " },
};

const WORDS: readonly ThreadWord[] = ["working", "waiting", "done"];

function leadingMark(name: string): { word: ThreadWord; length: number } | undefined {
	for (const word of WORDS) {
		const { icon, legacy } = MARKS[word];
		if (name.startsWith(icon)) return { word, length: icon.length };
		if (name.startsWith(legacy)) return { word, length: legacy.length };
	}
	return undefined;
}

/** `title` behind the mark of `word` (`🔄 title`). */
export function withThreadWord(word: ThreadWord, title: string): string {
	return `${MARKS[word].icon}${title}`;
}

/** The state `name` shows, by icon or by the old text mark; `undefined` when it shows none. */
export function threadWordOf(name: string): ThreadWord | undefined {
	return leadingMark(name)?.word;
}

/**
 * `name` without any leading state mark. The place a turn sees is the owner's wording: the mark changes every turn
 * and would otherwise look like a new place each time. A title the owner starts with one of the icons loses it too.
 */
export function withoutThreadWord(name: string): string {
	let base = name;
	for (let mark = leadingMark(base); mark !== undefined; mark = leadingMark(base)) base = base.slice(mark.length);
	return base.trim();
}
