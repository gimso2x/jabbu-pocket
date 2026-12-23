// The element-id rules of a card spec: reserved ids and a reference graph json-render can draw without losing content.
import type * as JsonRenderChat from "@json-render/chat";
import { getByPath, type RepeatStatePath, resolveRepeatItemStatePath, resolveRepeatStatePath } from "@json-render/core";
import { isRecord } from "../omp/type-guards";

/** Ids json-render would store with `out[id] = …`, where they hit the prototype instead of an own key. */
const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);

/** The most element visits `repeatIssues` allows; a longer children array is rejected without being scanned. */
const MAX_REPEAT_VISITS = 4000;

/** The reserved ids the spec uses as its root, an element key or a child reference, each once in order. */
export function reservedIds(spec: Record<string, unknown>): string[] {
	const elements = isRecord(spec.elements) ? spec.elements : {};
	const ids = [spec.root, ...Object.keys(elements)];
	for (const element of Object.values(elements))
		if (isRecord(element) && Array.isArray(element.children) && element.children.length <= MAX_REPEAT_VISITS)
			for (const child of element.children) ids.push(child);
	return [...new Set(ids.filter((id): id is string => typeof id === "string" && RESERVED_IDS.has(id)))];
}

/**
 * One issue per element id the spec cannot express without losing content. json-render keeps each output key once and
 * drops a revisit silently, so a reference to an element already reached (a cycle, a self reference, a second parent)
 * and an id with `#` (the key `repeat` gives its n-th copy, `id#n`) would make part of the card vanish.
 */
export function graphIssues(spec: Record<string, unknown>): string[] {
	const elements = isRecord(spec.elements) ? spec.elements : {};
	const issues = Object.keys(elements)
		.filter((id) => id.includes("#"))
		.map((id) => `element id "${id}" must not contain "#"`);
	// `children` is a list of element ids; a string would be read as one reference per character. An over-limit
	// array is rejected by `repeatIssues`, so it is not scanned here.
	for (const [id, element] of Object.entries(elements)) {
		if (!isRecord(element)) continue;
		const children = element.children;
		if (
			!(
				Array.isArray(children) &&
				(children.length > MAX_REPEAT_VISITS || children.every((c) => typeof c === "string"))
			)
		)
			issues.push(`element "${id}": children must be an array of element ids`);
	}
	// A `repeat` parent draws its child once per item under `id#n` keys, so that child may also have one plain parent;
	// two plain parents, or two `repeat` ones (their `id#n` keys collide), would drop content. `reached`: id → via repeat.
	const reached = new Map<string, { plain: boolean; repeat: boolean }>();
	// Walked with a stack, not recursion: a card nested tens of thousands deep must not overflow the call stack.
	const pending: Array<[id: unknown, viaRepeat: boolean]> = [[spec.root, false]];
	while (pending.length > 0) {
		const [id, viaRepeat] = pending.pop() ?? [];
		if (typeof id !== "string") continue;
		const seen = reached.get(id) ?? { plain: false, repeat: false };
		if (viaRepeat ? seen.repeat : seen.plain) {
			issues.push(`element "${id}" is referenced more than once (cycle or shared child)`);
			continue;
		}
		if (viaRepeat) seen.repeat = true;
		else seen.plain = true;
		reached.set(id, seen);
		const element = elements[id];
		if (!isRecord(element) || !Array.isArray(element.children) || element.children.length > MAX_REPEAT_VISITS) continue;
		const childViaRepeat = viaRepeat || isRecord(element.repeat);
		for (let i = element.children.length - 1; i >= 0; i--) pending.push([element.children[i], childViaRepeat]);
	}
	return [...new Set(issues)];
}

/**
 * One issue per element whose `repeat` is not an object with a `statePath` pointing at an array of the spec's state:
 * the renderer draws such an element's children once per item and drops them all otherwise. The walk mirrors the
 * renderer: from the root, a `repeat` child sees `resolveRepeatItemStatePath(path, index)` as its base path, which a
 * nested `{ $item }` statePath resolves against.
 */
export function repeatIssues(spec: Record<string, unknown>): string[] {
	if (!isRecord(spec.elements)) return [];
	const elements = spec.elements;
	const issues: string[] = [];
	for (const [id, element] of Object.entries(elements)) {
		if (!isRecord(element) || !Object.hasOwn(element, "repeat")) continue;
		if (!isRecord(element.repeat)) issues.push(`element "${id}": repeat must be an object with a statePath`);
		// json-render expands a repeat Table's rows and drops its children without a word; without repeat it refuses them.
		if (element.type === "Table" && Array.isArray(element.children) && element.children.length > 0)
			issues.push(`${id}: Table cannot have children`);
	}
	const visited = new Set<string>();
	const pending: Array<[id: unknown, base: string | undefined]> = [[spec.root, undefined]];
	let enqueued = 1;
	const overflow = (id: string) => `element "${id}": repeat expansion exceeds limit (${MAX_REPEAT_VISITS})`;
	while (pending.length > 0) {
		const [id, base] = pending.pop() ?? [];
		if (typeof id !== "string") continue;
		const key = JSON.stringify([id, base ?? null]);
		if (visited.has(key)) continue;
		visited.add(key);
		const element = elements[id];
		if (!isRecord(element)) continue;
		const children = Array.isArray(element.children) ? element.children : [];
		const { repeat } = element;
		if (!isRecord(repeat)) {
			if (children.length === 0) continue;
			if (children.length > MAX_REPEAT_VISITS - enqueued) {
				issues.push(overflow(id));
				break;
			}
			enqueued += children.length;
			for (const child of children) pending.push([child, base]);
			continue;
		}
		const { statePath } = repeat;
		const resolved =
			typeof statePath === "string" || (isRecord(statePath) && typeof statePath.$item === "string")
				? resolveRepeatStatePath(statePath as RepeatStatePath, base)
				: undefined;
		const items = resolved ? getByPath(spec.state, resolved) : undefined;
		if (!Array.isArray(items)) {
			issues.push(`element "${id}": repeat.statePath must point at an array in state`);
			continue;
		}
		if (items.length === 0) continue;
		// The renderer evaluates `visible` once per item even with no children, so a childless item costs one visit.
		const perItem = Math.max(1, children.length);
		if (items.length > Math.floor((MAX_REPEAT_VISITS - enqueued) / perItem)) {
			issues.push(overflow(id));
			break;
		}
		enqueued += items.length * perItem;
		for (let index = 0; index < items.length; index++)
			for (const child of children) pending.push([child, resolveRepeatItemStatePath(resolved as string, index)]);
	}
	return [...new Set(issues)];
}

let jr:
	| {
			mod: typeof JsonRenderChat;
			components: Omit<typeof JsonRenderChat.standardComponentDefinitions, "Actions" | "Button">;
	  }
	| undefined;
export function loadJsonRender() {
	if (jr) return jr;
	const mod = require("@json-render/chat") as typeof JsonRenderChat;
	const { Actions: _a, Button: _b, ...components } = mod.standardComponentDefinitions;
	jr = { mod, components };
	return jr;
}
