import { join } from "node:path";

/** How many plan files one lane's prompt points at. */
const MAX_PLANS = 5;

/** The repository-relative `doc/plans/<name>.md` paths `text` names, first `MAX_PLANS`, each once. */
export function planPathsIn(text: string): string[] {
	const paths = new Set(text.match(/(?<![\w./-])doc\/plans\/[\w.-]+\.md(?![\w/-]|\.\w)/g) ?? []);
	return [...paths].slice(0, MAX_PLANS);
}

/** The prompt lines saying where the records repository holds each plan the brief names (read-only for the lane). */
export function planLocations(brief: string | undefined, recordsRepo: string | undefined): string {
	const plans = recordsRepo === undefined ? [] : planPathsIn(brief ?? "");
	if (recordsRepo === undefined || plans.length === 0) return "";
	return `\n\n스펙 위치:\n${plans.map((path) => `- ${path} → ${join(recordsRepo, path)} (읽기 전용)`).join("\n")}`;
}
