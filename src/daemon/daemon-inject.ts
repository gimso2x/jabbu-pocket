import { cutCodePointSafe } from "../channel/text";
import { redact } from "../redact";

/** The marker carries the text's first line, masked before it is cut (a secret cut short no longer matches its pattern). */
export function injectPreview(text: string): string {
	const firstLine = redact(
		text
			.split("\n")
			.find((line) => line.trim() !== "")
			?.replace(/\s+/g, " ")
			.trim() ?? "",
	);
	return firstLine.length > 120 ? `${cutCodePointSafe(firstLine, 120)}…` : firstLine;
}
