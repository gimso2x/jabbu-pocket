// `<label for>` around its own control: the control must not vanish with the label.
import { describe, expect, test } from "bun:test";
import { parseForm } from "../src/omp/form";

const radio = (id: string, value: string) => `<input type="radio" id="${id}" name="x" value="${value}">`;
const options = (html: string) => {
	const field = parseForm(html)?.fields[0];
	return field?.kind === "choice" ? field.options.map((o) => [o.value, o.label]) : undefined;
};

describe("parseForm label for", () => {
	test("labels that both wrap and name their control keep the options and their text", () => {
		expect(
			options(
				`<form><label for="a">${radio("a", "1")} 하나</label><label for="b">${radio("b", "2")} 둘</label></form>`,
			),
		).toEqual([
			["1", "하나"],
			["2", "둘"],
		]);
	});

	test("a label next to its control still names it", () => {
		expect(
			options(`<form>${radio("a", "1")}<label for="a">하나</label>${radio("b", "2")}<label for="b">둘</label></form>`),
		).toEqual([
			["1", "하나"],
			["2", "둘"],
		]);
	});

	test("a label naming one control while wrapping another loses neither", () => {
		const form = parseForm(`<form><input id="a" name="first"><label for="a">Text <input name="second"></label></form>`);
		expect(form?.fields.map((f) => [f.name, f.title])).toEqual([
			["first", "Text"],
			["second", "Text"],
		]);
	});
});
