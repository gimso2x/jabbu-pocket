// `config.json` key `runtime` (settings of the non-omp agent runtimes), parsed here to keep `config.ts` within its size ratchet.

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { asRecord, CONTROL_CHARS, invalid, optionalString } from "./config-validate";

/** `runtime.gjc`: the Gajae Code (`gjc`) agent runtime (`agent: "gjc"`). */
export interface GjcRuntimeConfig {
	/** Absolute path of the gjc CLI; default resolves `gjc` on the child PATH. */
	executable?: string;
	/** gjc agent directory handed to the child as `GJC_CODING_AGENT_DIR`; default is gjc's own (`~/.gjc/agent`). */
	agentDir?: string;
	/** Model preset a new session starts with. */
	preset?: string;
	/** End the conversation's session host (~0.5 GB RSS) when its child stops; the next turn resumes the session. Default true. */
	terminateHostOnStop?: boolean;
}

export interface RuntimeConfig {
	gjc?: GjcRuntimeConfig;
}

const GJC_KEYS = new Set(["executable", "agentDir", "preset", "terminateHostOnStop"]);

function absoluteDir(configPath: string, field: string, raw: string): string {
	if (CONTROL_CHARS.test(raw)) invalid(configPath, field);
	const path = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
	if (!isAbsolute(path)) invalid(configPath, field);
	return resolve(path);
}

function gjcOf(configPath: string, value: unknown): GjcRuntimeConfig {
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, "runtime.gjc");
	for (const key of Object.keys(record)) if (!GJC_KEYS.has(key)) invalid(configPath, `runtime.gjc.${key}`);
	const executable = optionalString(configPath, record, "executable", "runtime.gjc.executable");
	if (executable !== undefined && !isAbsolute(executable)) invalid(configPath, "runtime.gjc.executable");
	const agentDir = optionalString(configPath, record, "agentDir", "runtime.gjc.agentDir");
	const preset = optionalString(configPath, record, "preset", "runtime.gjc.preset");
	const terminateHostOnStop = record.terminateHostOnStop;
	if (terminateHostOnStop !== undefined && typeof terminateHostOnStop !== "boolean")
		invalid(configPath, "runtime.gjc.terminateHostOnStop");
	return {
		...(executable === undefined ? {} : { executable }),
		...(agentDir === undefined ? {} : { agentDir: absoluteDir(configPath, "runtime.gjc.agentDir", agentDir) }),
		...(preset === undefined ? {} : { preset }),
		...(terminateHostOnStop === undefined ? {} : { terminateHostOnStop }),
	};
}

/** `runtime`: `{ gjc?: GjcRuntimeConfig }`; any other key is refused. */
export function runtimeOf(configPath: string, value: unknown): RuntimeConfig | undefined {
	if (value === undefined) return undefined;
	const record = asRecord(value);
	if (record === undefined) invalid(configPath, "runtime");
	for (const key of Object.keys(record)) if (key !== "gjc") invalid(configPath, `runtime.${key}`);
	return record.gjc === undefined ? {} : { gjc: gjcOf(configPath, record.gjc) };
}
