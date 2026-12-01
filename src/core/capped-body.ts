/**
 * Reads a body with a byte cap; a declared length past it is refused before any byte is read. `label` names the
 * source in the error text (`<label> body too large` / `<label> body over <n> bytes`).
 */
export async function readCappedText(res: Response, maxBytes: number, label: string): Promise<string> {
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`${label} body too large: ${declared} bytes`);
	const reader = res.body?.getReader();
	if (reader === undefined) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new Error(`${label} body over ${maxBytes} bytes`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return new TextDecoder().decode(out);
}
