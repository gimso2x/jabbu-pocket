// The SUPER workflow names omp-superkit registers as commands, their legacy ULW spellings, and the read of a text's
// leading call. Ported from omp-superagent src/workflow.ts (c11a6e4), checked against omp-superkit super.ts.

export const WORKFLOW_NAMES = [
	"jevify",
	"super",
	"superstack",
	"super-graph",
	"super-plan",
	"super-loop",
	"super-run",
	"super-research",
] as const;
export type WorkflowName = (typeof WORKFLOW_NAMES)[number];

/** The pre-SUPER name of each workflow, accepted as legacy input aliases and normalized to canonical SUPER names. */
const LEGACY_NAMES: Record<Exclude<WorkflowName, "jevify" | "superstack">, string> = {
	super: "ulw",
	"super-graph": "mass-ulw",
	"super-plan": "ulw-plan",
	"super-loop": "ulw-loop",
	"super-run": "ulw-execute",
	"super-research": "ulw-research",
};

const canonical = new RegExp(
	String.raw`^(${Object.keys(LEGACY_NAMES).join("|")})\b(?![-_.]?[A-Za-z0-9])(?=[\s:.,!?]|$)`,
	"i",
);
const superstackCall = /^superstack(?=\s|$)/i;
const superstackControlPrefix = /^\s*(?:\/?superstack|\/skill:superstack)(?=\s|$)\s*/i;
const nativeSuperstackPrefix = /^\s*\/skill:superstack(?=\s|$)/;
const aliases: Array<[WorkflowName, RegExp]> = [
	["super-research", /^(?:ulw|mass[\s-]*ulw|ulw[\s-]*mass|mulw|meth)[\s-]*research\b/i],
	["super-graph", /^(?:mass[\s-]*ulw|ulw[\s-]*mass|mulw|meth)\b/i],
	["super-plan", /^ulw[\s-]*plan\b/i],
	["super-loop", /^ulw[\s-]*loop\b/i],
	["super-run", /^ulw[\s-]*execute\b/i],
];
const identifierTail = /^(?:[-_][A-Za-z0-9]|\.[A-Za-z0-9]|[-_.]?[A-Za-z0-9]*[/\\])/;
const leadingUri = /^\s*\/?[a-z][a-z0-9+.-]*:\/\//i;

/** The canonical workflow a name stands for, the legacy ULW spelling included; undefined = no workflow name. */
export function workflowNamed(name: string): WorkflowName | undefined {
	if ((WORKFLOW_NAMES as readonly string[]).includes(name)) return name as WorkflowName;
	return (Object.keys(LEGACY_NAMES) as Array<keyof typeof LEGACY_NAMES>).find((key) => LEGACY_NAMES[key] === name);
}

/** Whether `text` is a bare Superstack mode toggle (`/superstack`, `superstack`, `/skill:superstack`, optional `off`) with no task. */
export function isSuperstackControl(text: string): boolean {
	const match = superstackControlPrefix.exec(text);
	if (!match) return false;
	if (/^\s*\/skill:/i.test(match[0]) && !nativeSuperstackPrefix.test(match[0])) return false;
	const rest = text.slice(match[0].length).trim();
	return rest === "" || rest === "off";
}

/** The workflow a text starts with and how many characters its call (name and slash prefix) takes. */
export function leadingWorkflow(text: string): { name: WorkflowName; length: number } | null {
	// Unlike the SUPER commands, native jevify is lowercase prose, never a slash command.
	const native = /^\s*jevify(?=$|[\s:.,!?])/.exec(text);
	if (native && !identifierTail.test(text.slice(native[0].length))) return { name: "jevify", length: native[0].length };
	// omp-superkit masks URLs before reading its selectors: `/super://x` is no call.
	if (leadingUri.test(text)) return null;
	const prefix = /^\s*\/?/.exec(text)?.[0].length ?? 0;
	const leading = text.slice(prefix);
	const stack = superstackCall.exec(leading);
	if (stack) return { name: "superstack", length: prefix + stack[0].length };
	const primary = canonical.exec(leading);
	if (primary) return { name: primary[0].toLowerCase() as WorkflowName, length: prefix + primary[0].length };
	for (const [name, expression] of aliases) {
		const match = expression.exec(leading);
		if (
			match &&
			/^(?:[\s:.,!?]|$)/.test(leading.slice(match[0].length)) &&
			!identifierTail.test(leading.slice(match[0].length))
		) {
			return { name, length: prefix + match[0].length };
		}
	}
	const plain = /^(?:ultrawork|ulw)\b/i.exec(leading);
	if (!plain) return null;
	const tail = leading.slice(plain[0].length);
	if (/^[-_.]?[A-Za-z0-9]*[/\\]/.test(tail)) return null;
	// Native ULW permits a suffix only for its named workflow family; other identifiers and paths are data.
	if (identifierTail.test(tail) && !/^[-_](?:loop|plan|research|execute|mass)(?![-_.]?[A-Za-z0-9])/i.test(tail)) {
		return null;
	}
	return { name: "super", length: prefix + plain[0].length };
}

/** The head's pick (`jabbu_work_start` `workflow`): the name goes on the prompt's first line, the reason is shown. */
export interface WorkflowChoice {
	name: WorkflowName;
	reason: string;
}

const nativeWords =
	/(?<![\p{L}\p{N}_./\\-])(?<!::)(?:ultrathink|orchestrate|workflowz|jevify)(?![\p{L}\p{N}_/\\-])(?!\.[\p{L}\p{N}_-])(?!\()/u;
/** The omp keyword each workflow adds after its name (`jevify`, `superstack`, and plain `super` add none). */
export const nativeWord: Partial<Record<WorkflowName, string>> = {
	"super-plan": "ultrathink",
	"super-loop": "orchestrate",
	"super-run": "orchestrate",
	"super-graph": "workflowz",
	"super-research": "workflowz",
};

/**
 * First line of a lane prompt: the workflow name, then omp's default keyword for it unless the brief already carries
 * a native keyword of its own. `undefined` = no workflow chosen, no line.
 */
export function workflowLine(name: WorkflowName | undefined, brief: string | undefined): string | undefined {
	if (name === undefined) return undefined;
	const keyword = nativeWord[name];
	return keyword === undefined || nativeWords.test(brief ?? "") ? name : `${name} ${keyword}`;
}
