/** Runs the status page's inline script over a stand-in DOM. */
export type Drawn = string | DrawnElement;

export interface DrawnElement {
	tag: string;
	cls: string;
	href?: string;
	open?: boolean;
	attrs: Record<string, string>;
	kids: Drawn[];
	append(...k: Drawn[]): void;
	/** Calls the listeners the page added for `type`. */
	emit(type: string): void;
}

function element(tag: string) {
	const listeners = new Map<string, Array<() => void>>();
	return {
		tag,
		cls: "",
		kids: [] as Drawn[],
		style: {},
		open: false,
		attrs: {} as Record<string, string>,
		set className(value: string) {
			this.cls = value;
		},
		set textContent(value: string) {
			this.kids = [value];
		},
		append(...k: Drawn[]) {
			this.kids.push(...k);
		},
		replaceChildren(...k: Drawn[]) {
			this.kids = k;
		},
		setAttribute(name: string, value: string) {
			this.attrs[name] = value;
		},
		addEventListener(type: string, listener: () => void) {
			listeners.set(type, [...(listeners.get(type) ?? []), listener]);
		},
		emit(type: string) {
			for (const listener of listeners.get(type) ?? []) listener();
		},
	};
}

/**
 * Draws `snapshot`. `all` is every element on the page right now; `refresh` runs the page's next poll with a new
 * snapshot.
 */
export async function drawPage(snapshot: unknown) {
	const html = await Bun.file(new URL("../../src/dashboard/page.html", import.meta.url)).text();
	const script = /<script>\n([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
	const done = Promise.withResolvers<string>();
	const roots = new Map<string, ReturnType<typeof element>>();
	const document = {
		hidden: false,
		createElement: element,
		addEventListener() {},
		getElementById(id: string) {
			const root = roots.get(id) ?? element("div");
			roots.set(id, root);
			// The script writes the clock last, after a successful draw or a failed one.
			if (id === "when")
				Object.defineProperty(root, "textContent", { configurable: true, set: (v: string) => done.resolve(v) });
			return root;
		},
	};
	let current = snapshot;
	let failed: unknown;
	let poll = async (): Promise<void> => {};
	new Function("document", "fetch", "setInterval", "console", script)(
		document,
		async () => Response.json(current),
		(tick: () => Promise<void>) => {
			poll = tick;
		},
		{
			error: (error: unknown) => {
				failed = error;
				done.reject(error);
			},
		},
	);
	await done.promise;
	const walk = (n: Drawn): DrawnElement[] => (typeof n === "string" ? [] : [n, ...n.kids.flatMap(walk)]);
	const text = (n: Drawn): string => (typeof n === "string" ? n : n.kids.map(text).join(""));
	return {
		text,
		get all(): DrawnElement[] {
			return [...roots.values()].flatMap((root) => walk(root as unknown as Drawn));
		},
		async refresh(next: unknown): Promise<void> {
			current = next;
			await poll();
			if (failed !== undefined) throw failed;
		},
	};
}
