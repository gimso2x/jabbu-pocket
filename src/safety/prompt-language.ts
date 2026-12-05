/** Language of the safety floors text (`config.promptLanguage`): both sentences of each line, or one language. */
export const PROMPT_LANGUAGES = ["both", "ko", "en"] as const;

export type PromptLanguage = (typeof PROMPT_LANGUAGES)[number];

/**
 * One floors line in each `promptLanguage`. `both` is what the text was before the setting existed (Korean, a space, then
 * English; or English first for the ask lines), so a bot without the key keeps its bytes and its prompt cache.
 */
export interface Bilingual {
	ko: string;
	en: string;
	both: string;
}

/** The bullet or number a line opens with, which the English-only text keeps. */
const LIST_MARKER = /^(?:- |\d+\. )/;

/** Korean then English; `enFull` is the English-only text when it says more than the English tail of `both`. */
export const bi = (ko: string, en: string, enFull: string = `${LIST_MARKER.exec(ko)?.[0] ?? ""}${en}`): Bilingual => ({
	ko,
	en: enFull,
	both: `${ko} ${en}`,
});

/**
 * A guidance line (format, tools) that `both` writes in Korean only: the owner's language carries the instruction and
 * the English tail doubled the tokens. `en` stays the English-only text.
 */
export const koBoth = (ko: string, en: string, enFull?: string): Bilingual => ({ ...bi(ko, en, enFull), both: ko });

/** English then Korean, the order of the ask lines. */
export const enFirst = (en: string, ko: string): Bilingual => ({ ko, en, both: `${en} ${ko}` });

/** A line `both` writes in Korean only. */
export const koOnly = (ko: string, en: string): Bilingual => ({ ko, en, both: ko });

/** A section heading: `both` joins the two with " / ". */
export const heading = (marks: string, ko: string, en: string): Bilingual => ({
	ko: `${marks}${ko}`,
	en: `${marks}${en}`,
	both: `${marks}${ko} / ${en}`,
});

export const say = (line: Bilingual, language: PromptLanguage): string => line[language];

/** An empty line between sections. */
export const BLANK: Bilingual = { ko: "", en: "", both: "" };
