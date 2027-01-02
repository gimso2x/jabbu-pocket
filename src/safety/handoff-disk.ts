/**
 * Disk-erasing and formatting tools for `handoff-risk.ts` beyond the plain `mkfs` and `dd of=/dev/` text rules:
 * `wipefs`, `sgdisk`, `blkdiscard`, `shred`, `mke2fs`, `mkswap`, `newfs*`, and `diskutil` on real raw block devices
 * (or macOS disks). Rehearsals (`-n`, `--no-act`, `--pretend`, `-N`), help/version runs, disk images, loop devices,
 * and plain files stay clear.
 */

import { posix } from "node:path";

export interface DiskHit {
	rule: "disk_destructive";
	start: number;
	end: number;
}

interface DiskToken {
	word: string;
	start: number;
	end: number;
}

const ARGS_CHARS = 1024;
const WIPE_TOOL_RE = /\b(?:wipefs|sgdisk|blkdiscard|shred|mke2fs|mkswap|newfs(?:_\w+)?|diskutil)\b/i;
const DISK_MENTION_RE = /\/dev\/|diskutil/i;
const COMMAND_RE = new RegExp(
	`(?:^|[\\s;&|\`(])((?:[^\\s;&|\`("']*\\/)?(wipefs|sgdisk|blkdiscard|shred|mke2fs|mkswap|newfs(?:_\\w+)?|diskutil))\\s+([^;&|\`\\n]{0,${ARGS_CHARS}})`,
	"gi",
);

const RAW_DEVICE_RE =
	/^\/dev\/(?:(?:sd|hd|vd|xvd|nvme\d|mmcblk|md[\d/]|dm-|r?disk\d)[^/]*|mapper\/(?!control$|loop)[^/]+|disk\/by-[a-z]+\/[^/]+)$/;
// LVM spelling `/dev/<vg>/<lv>`, excluding non-disk directories under `/dev/`.
const LVM_DEVICE_RE =
	/^\/dev\/(?!(?:shm|fd|pts|usb|bus|char|cpu|dri|input|snd|net|serial|vfio|mqueue|hugepages|mapper|disk|rmt|virtio-ports|infiniband|nvidia-caps|bsg|dvb)\/)[^/]+\/[^/]+$/;
const MAC_DISK_RE = /^(?:\/dev\/)?r?disk\d+(?:s\d+)*$/i;

const INFO_FLAGS = new Set(["--help", "--version", "-V"]);
const DISKUTIL_WRITES = new Set([
	"erasedisk",
	"erasevolume",
	"zerodisk",
	"randomdisk",
	"secureerase",
	"reformat",
	"partitiondisk",
]);

function isRawBlockDevice(path: string): boolean {
	if (!path.startsWith("/")) return false;
	const normalized = posix.normalize(path).replace(/^\/\/+/, "/");
	return RAW_DEVICE_RE.test(normalized) || LVM_DEVICE_RE.test(normalized);
}

function tokenizeArgs(args: string, baseOffset: number): DiskToken[] {
	const tokens: DiskToken[] = [];
	let i = 0;
	while (i < args.length) {
		while (i < args.length && /\s/.test(args.charAt(i))) i++;
		if (i >= args.length) break;
		const start = i;
		let word = "";
		let quote = "";
		while (i < args.length) {
			const ch = args.charAt(i);
			if (quote !== "") {
				if (ch === quote) quote = "";
				else if (quote === '"' && ch === "\\" && i + 1 < args.length) {
					word += args.charAt(i + 1);
					i++;
				} else word += ch;
			} else if (ch === "'" || ch === '"') quote = ch;
			else if (ch === "\\" && i + 1 < args.length) {
				word += args.charAt(i + 1);
				i++;
			} else if (/\s/.test(ch)) break;
			else word += ch;
			i++;
		}
		tokens.push({ word, start: baseOffset + start, end: baseOffset + i });
	}
	return tokens;
}

function collectFlags(tokens: readonly DiskToken[], valued: string): Set<string> {
	const flags = new Set<string>();
	for (const { word } of tokens) {
		if (word === "--") break;
		if (word.startsWith("--")) {
			flags.add(word.split("=", 1)[0] ?? word);
		} else if (word.startsWith("-") && word.length > 1) {
			for (let i = 1; i < word.length; i++) {
				const letter = word.charAt(i);
				flags.add(`-${letter}`);
				if (valued.includes(letter)) break;
			}
		}
	}
	return flags;
}

function hasFlag(flags: ReadonlySet<string>, names: readonly string[]): boolean {
	for (const flag of flags) {
		for (const name of names) {
			if (flag === name || (flag.length > 2 && name.startsWith(flag))) return true;
		}
	}
	return false;
}

/** Returns the end offset of the last targeted raw block device token, or `undefined` if none match. */
function rawDiskHitEnd(
	tokens: readonly DiskToken[],
	opts: { valued?: string; needs?: readonly string[]; unless?: readonly string[] } = {},
): number | undefined {
	const flags = collectFlags(tokens, opts.valued ?? "");
	if (hasFlag(flags, [...INFO_FLAGS, ...(opts.unless ?? [])])) return undefined;
	if (opts.needs !== undefined && !hasFlag(flags, opts.needs)) return undefined;
	let lastEnd: number | undefined;
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i - 1]?.word === "--random-source") continue;
		const tok = tokens[i];
		if (tok !== undefined && isRawBlockDevice(tok.word)) lastEnd = tok.end;
	}
	return lastEnd;
}

function diskutilHitEnd(tokens: readonly DiskToken[]): number | undefined {
	const flags = collectFlags(tokens, "");
	if (hasFlag(flags, [...INFO_FLAGS])) return undefined;
	const firstVerb = tokens.find((tok) => tok.word.toLowerCase() !== "quiet")?.word.toLowerCase();
	if (firstVerb === undefined || !DISKUTIL_WRITES.has(firstVerb)) return undefined;
	let lastEnd: number | undefined;
	for (const tok of tokens) {
		if (MAC_DISK_RE.test(tok.word)) lastEnd = tok.end;
	}
	return lastEnd;
}

const TOOL_CHECKS: Readonly<Record<string, (tokens: readonly DiskToken[]) => number | undefined>> = {
	wipefs: (tokens) =>
		rawDiskHitEnd(tokens, { valued: "oOt", needs: ["-a", "--all"], unless: ["-n", "--no-act", "-h"] }),
	sgdisk: (tokens) =>
		rawDiskHitEnd(tokens, {
			valued: "aAbcCdijklmnNrRStTuU",
			needs: ["-z", "-Z", "-o", "--zap", "--zap-all", "--clear"],
			unless: ["-P", "--pretend"],
		}),
	blkdiscard: (tokens) => rawDiskHitEnd(tokens, { valued: "olp", unless: ["-h"] }),
	shred: (tokens) => rawDiskHitEnd(tokens, { valued: "ns" }),
	mke2fs: (tokens) => rawDiskHitEnd(tokens, { valued: "bCdEefgGiIJlLmMNoOrtTUz", unless: ["-n"] }),
	mkswap: (tokens) => rawDiskHitEnd(tokens, { valued: "eLoipsUv", unless: ["-h"] }),
	diskutil: diskutilHitEnd,
};

/**
 * `disk_destructive` hits for disk-erasing and formatting tools targeting real raw block devices. Each hit ends at the
 * last targeted device token so trailing forbidding clauses stay visible to `commandContext`.
 */
export function diskEraseHits(line: string): DiskHit[] {
	if (!WIPE_TOOL_RE.test(line) || !DISK_MENTION_RE.test(line)) return [];
	const hits: DiskHit[] = [];
	COMMAND_RE.lastIndex = 0;
	for (const match of line.matchAll(COMMAND_RE)) {
		const cmdToken = match[1] ?? "";
		const toolName = (match[2] ?? "").toLowerCase();
		const rawArgs = match[3] ?? "";
		const argsOffset = match.index + match[0].length - rawArgs.length;
		const check = /^newfs(?:_\w+)?$/.test(toolName)
			? (tokens: readonly DiskToken[]) => rawDiskHitEnd(tokens, { unless: ["-N"] })
			: TOOL_CHECKS[toolName];
		const end = check?.(tokenizeArgs(rawArgs, argsOffset));
		if (end === undefined) continue;
		const start = match.index + match[0].indexOf(cmdToken);
		hits.push({ rule: "disk_destructive", start, end });
	}
	return hits;
}
