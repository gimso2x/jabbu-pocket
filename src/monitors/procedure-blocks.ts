import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { MAX_PROCEDURE_BYTES, resolveProcedureFile } from "./spec";

/** Procedure-file reading for monitor fires (moved out of `scheduler.ts`, which is at its LOC limit). */

/**
 * The procedure files of one fire, read now: one block per file, a `읽기 실패` line for an unreadable one (the fire
 * goes on), and a truncation marker past `MAX_PROCEDURE_BYTES`; a path that left its root counts as unreadable.
 */
export function buildProcedureBlocks(
	files: readonly string[],
	roots: { workspaceDir: string; scriptsRoot: string },
): string {
	let remaining = MAX_PROCEDURE_BYTES;
	const blocks: string[] = [];
	for (const file of files) {
		const head = `[절차 파일 ${file}]`;
		if (remaining <= 0) {
			blocks.push(`${head} 건너뜀: 절차 파일 합계 ${MAX_PROCEDURE_BYTES / 1024}KiB 제한 초과`);
			continue;
		}
		try {
			const real = resolveProcedureFile(file, roots.workspaceDir, roots.scriptsRoot);
			const size = statSync(real).size;
			const buffer = Buffer.alloc(Math.min(size, remaining));
			const fd = openSync(real, "r");
			let read = 0;
			// The size is re-read after the read: a file that grew in between is truncated with a marker,
			// and one that shrank does not get a spurious one — the stale size decides only the buffer.
			let fresh = size;
			try {
				while (read < buffer.length) {
					const n = readSync(fd, buffer, read, buffer.length - read, read);
					if (n === 0) break;
					read += n;
				}
				fresh = fstatSync(fd).size;
			} finally {
				closeSync(fd);
			}
			remaining -= read;
			const cut = fresh > read;
			let text = buffer.subarray(0, read).toString("utf8");
			// A cut inside a multi-byte character leaves one replacement character at the end.
			if (cut) text = text.replace(/\uFFFD$/, "");
			blocks.push(
				`${head}\n${text}${cut ? `\n…[잘림: 파일 ${fresh}바이트 중 ${read}바이트만 포함, 합계 ${MAX_PROCEDURE_BYTES / 1024}KiB 제한]` : ""}`,
			);
		} catch (error) {
			blocks.push(`${head} 읽기 실패: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return blocks.join("\n\n");
}
