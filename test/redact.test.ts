import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { redactHistoricalAttachments } from "../src/channel/attachment-scope";
import { coldResumeContextBlock } from "../src/core/mailbox-cold-resume";
import { buildRecallBlock } from "../src/core/recall";
import {
	byteLength,
	clearSecretIndex,
	indexEphemeralSecretValue,
	indexSecretValue,
	maskPersonal,
	REDACTED,
	redact,
	truncateUtf8,
} from "../src/redact";
import { maskHomePath } from "../src/redact-home";
import { maskingReplacer } from "../src/redact-json";
import { cpuNow } from "./helpers/cpu-time";

describe("redact", () => {
	test.each([
		"xoxb-TEST-0",
		"xoxa-TEST-0",
		"xoxp-TEST-0",
		"xoxo-TEST-0",
		"xoxs-TEST-0",
		"xoxr-TEST-0",
		"xoxe-TEST-0",
		"xoxc-TEST-0",
		"xoxd-TEST-0",
		"xapp-TEST-0",
		"sk-TEST-0",
		"sk-ant-TEST-0",
		`ghp_${"A".repeat(36)}`,
		`gho_${"b1".repeat(15)}`,
		`ghu_${"C".repeat(20)}`,
		`ghs_${"D".repeat(36)}`,
		`ghr_${"e".repeat(36)}`,
		`github_pat_${"F".repeat(22)}_${"g".repeat(59)}`,
		`ya29.${"A".repeat(80)}`,
	])("%s is replaced", (token) => {
		expect(redact(`before ${token} after`)).toBe(`before ${REDACTED} after`);
	});

	test("sk-ant- token is one replacement, not two", () => {
		expect(redact("sk-ant-api03-TEST_0")).toBe(REDACTED);
	});

	test("short token shapes are replaced too", () => {
		expect(redact("xoxb-a")).toBe(REDACTED);
	});

	test("multiple tokens and ordinary words", () => {
		expect(redact("xoxb-TEST-0,xapp-TEST-0 task-1 risk-free disk-usage")).toBe(
			`${REDACTED},${REDACTED} task-1 risk-free disk-usage`,
		);
	});

	test("short gh_ lookalikes and plain words survive", () => {
		expect(redact("ghp_short ghx_AAAAAAAAAAAAAAAAAAAAAAAA light_weight")).toBe(
			"ghp_short ghx_AAAAAAAAAAAAAAAAAAAAAAAA light_weight",
		);
	});

	test("text without secrets is unchanged", () => {
		expect(redact("plain text 한글")).toBe("plain text 한글");
	});

	// Not a real token: the bot-token shape (base64url id . 6-char stamp . HMAC) assembled at runtime.
	const discordToken = [`MTA${"x".repeat(21)}`, "Gh_9-k", `${"Ab-_9".repeat(7)}z`].join(".");

	test("a Discord bot token shape is replaced", () => {
		expect(redact(`토큰 ${discordToken} 끝`)).toBe(`토큰 ${REDACTED} 끝`);
		expect(redact(`Bot ${discordToken}`)).toBe(`Bot ${REDACTED}`);
	});

	test("a short ya29 body is not a token", () => {
		expect(redact("ya29.short and ya29. alone")).toBe("ya29.short and ya29. alone");
	});

	test("dotted words, versions, hosts and JWT-like headers are not Discord tokens", () => {
		const plain = "v1.2.3 api.discord.com a.b.c jabbu.config.json eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.abc";
		expect(redact(plain)).toBe(plain);
	});

	test("URL-encoded and raw base64 Slack xoxd cookies and dotted xoxe rotating tokens are masked whole", () => {
		const xoxdEncoded = ["xo", "xd-", "ABCDEFghijkl%2FMNOPqrst%2Bwx%3D"].join("");
		const xoxdRaw = ["xo", "xd-", "abc+def/ghi=jkl"].join("");
		const xoxeRotating = ["xo", "xe.", "xo", "xp-1-Mi0yLTEyMzQ1Njc4"].join("");
		const xoxeBotRotating = ["xo", "xe.", "xo", "xb-1-TEST_0"].join("");
		for (const token of [xoxdEncoded, xoxdRaw, xoxeRotating, xoxeBotRotating]) {
			expect(redact(`before ${token} after`)).toBe(`before ${REDACTED} after`);
			expect(redact(`SLACK_TOKEN=${token}`)).toBe(`SLACK_TOKEN=${REDACTED}`);
		}
		expect(redact(`d=${xoxdEncoded}; Path=/`)).toBe(`d=${REDACTED}; Path=/`);
	});

	test("Slack xoxd/xoxe boundaries avoid false positives and leave surrounding text intact", () => {
		const plain = `https://example.com/a%2Fb+c=d q=foo%2Fbar%3D ${["xo", "xe."].join("")}plain ${["xo", "xe.", "xo", "xp"].join("")}`;
		expect(redact(plain)).toBe(plain);
		expect(redact(`${["xo", "xd-"].join("")}a/b`)).toBe(`${REDACTED}/b`);
		expect(redact(`my${["xo", "xe.", "xo", "xp-1-TEST"].join("")}`)).toBe(`my${["xo", "xe."].join("")}${REDACTED}`);
		expect(redact(`my_${["xo", "xd-"].join("")}1234567890/path`)).toBe(`my_${REDACTED}/path`);
	});
});

describe("fable IMP-13: cloud keys, webhook URLs and private keys", () => {
	// Assembled at run time so no secret scanner reads these fakes as real credentials.
	test.each([
		["AKIA", "TESTTESTTEST0000"],
		["ASIA", "TESTTESTTEST0000"],
		["AIza", `Sy${"T".repeat(31)}-0`],
		["glpat-", "TEST_TEST_TEST_TEST_0"],
		// minimum lengths of the npm_ and sk_/rk_ rules are heuristic matching thresholds, not provider-verified lengths
		["npm_", `TEST${"0".repeat(32)}`],
		["sk_live_", `TEST${"0".repeat(20)}`],
		["rk_live_", `TEST${"0".repeat(20)}`],
		["sk_test_", `TEST${"0".repeat(20)}`],
		["rk_test_", `TEST${"0".repeat(20)}`],
		["https://hooks.slack.com/services/", "T00000000/B00000000/TESTTESTTESTTESTTESTTEST"],
		["https://discord.com/api/webhooks/", `123456789012345678/${"T".repeat(68)}`],
		["https://discordapp.com/api/webhooks/", `123456789012345678/${"t".repeat(68)}`],
		["hf_", "T".repeat(34)],
		["SG.", `${"T".repeat(22)}.${"U".repeat(43)}`],
		["gsk_", "T".repeat(52)],
		["dop_v1_", "a1".repeat(32)],
		["xai-", "T".repeat(48)],
	])("%s… is replaced", (head, tail) => {
		expect(redact(`before ${head}${tail} after`)).toBe(`before ${REDACTED} after`);
	});

	test("a PEM private key block is masked from BEGIN to END, the text around it stays", () => {
		const kind = "RSA PRIVATE KEY";
		const block = [
			`-----BEGIN ${kind}-----`,
			"MIIEowIBAAKCAQEAtest",
			"TESTTESTTESTTEST==",
			`-----END ${kind}-----`,
		].join("\n");
		expect(redact(`key:\n${block}\ndone`)).toBe(`key:\n${REDACTED}\ndone`);
		const ssh = "OPENSSH PRIVATE KEY";
		expect(redact([`-----BEGIN ${ssh}-----`, "b3BlbnNzaC1rZXktdjEAtest", `-----END ${ssh}-----`].join("\n"))).toBe(
			REDACTED,
		);
	});

	test("a PEM private key cut off before its END line is masked up to the first non-base64 line", () => {
		const kind = "RSA PRIVATE KEY";
		const cut = [`-----BEGIN ${kind}-----`, "MIIEowIBAAKCAQEAtesttest", "TESTTESTTESTTESTTEST=="].join("\n");
		expect(redact(`key:\n${cut}\ndone`)).toBe(`key:\n${REDACTED}\ndone`);
		// A lone header with no body line is not a key fragment: it stays.
		expect(redact(`error: missing -----BEGIN ${kind}----- in file`)).toBe(
			`error: missing -----BEGIN ${kind}----- in file`,
		);
	});

	test("lookalikes survive: a public key, AKIA in a word, a webhook docs URL", () => {
		const text =
			"-----BEGIN PUBLIC KEY----- AKIAX https://discord.com/api/webhooks docs https://hooks.slack.com/ glpat-x";
		expect(redact(text)).toBe(text);
	});

	test("npm and Stripe lookalikes survive: npm env names, short bodies, a longer word holding the prefix, sk_ without live/test", () => {
		const text =
			"npm_config_registry npm_package_name npm_short sk_live_short rk_test_abc xnpm_" +
			"0".repeat(32) +
			" my_sk_live_" +
			"0".repeat(20) +
			" sk_prod_" +
			"0".repeat(20) +
			" pk_live_" +
			"0".repeat(20);
		expect(redact(text)).toBe(text);
	});

	test("new provider lookalikes survive: short bodies and a longer word holding the prefix", () => {
		const text = "hf_short xhf_012345678901234567890 gsk_short dop_v1_abc xai-short SG.a.b";
		expect(redact(text)).toBe(text);
	});
});

describe("qa50b I-20: a token split by a line break", () => {
	test("is masked whole, both halves", () => {
		const out = redact("card: ghp_abcdefghijklmnop\nqrstuvwxyz0123456789 end");
		expect(out).toBe(`card: ${REDACTED} end`);
		const tail = redact(`x ghp_${"A".repeat(10)}\r\n${"B".repeat(26)} y`);
		expect(tail).toBe(`x ${REDACTED} y`);
	});

	test("plain multi-line prose and the line after a complete token are untouched", () => {
		expect(redact("line one\nline two")).toBe("line one\nline two");
		expect(redact("a xoxb-TEST-0\nnext line")).toBe(`a ${REDACTED}\nnext line`);
		expect(redact(`a ghp_${"A".repeat(36)}\nnext`)).toBe(`a ${REDACTED}\nnext`);
	});
});

describe("byte budget", () => {
	test("truncateUtf8 never splits a code point", () => {
		const s = "가나다"; // 3 bytes each
		expect(truncateUtf8(s, 7)).toBe("가나");
		expect(truncateUtf8(s, 9)).toBe(s);
		expect(truncateUtf8("a😀b", 4)).toBe("a");
		expect(truncateUtf8("abc", 0)).toBe("");
	});

	test("budget is applied after masking: growth from masking cannot exceed it", () => {
		const input = "xoxb-a"; // 6 bytes raw, 10 bytes masked
		expect(byteLength(input)).toBe(6);
		const out = truncateUtf8(redact(input), 8);
		expect(byteLength(out)).toBeLessThanOrEqual(8);
		expect(out).not.toContain("xoxb");
	});

	test("shrinking masks leave room for later content", () => {
		const input = `xoxb-${"A".repeat(100)} tail`;
		expect(truncateUtf8(redact(input), 30)).toBe(`${REDACTED} tail`);
	});

	test("result in bytes never exceeds the budget for multibyte output", () => {
		const out = truncateUtf8(redact(`한글 xapp-TEST-0 ${"가".repeat(50)}`), 40);
		expect(byteLength(out)).toBeLessThanOrEqual(40);
		expect(out).not.toContain("xapp-");
	});

	test("a URL password and signed-query values are masked, the rest of the link stays", () => {
		expect(redact("fatal: unable to access 'https://deploy:hunter2pass@git.example.com/a/b.git/'")).toBe(
			`fatal: unable to access 'https://deploy:${REDACTED}@git.example.com/a/b.git/'`,
		);
		expect(redact("https://u:p@ss@host.example/x")).toBe(`https://u:${REDACTED}@host.example/x`);
		expect(redact("https://b.example/x.zip?X-Amz-Credential=AKIDEXAMPLE%2Fs3&X-Amz-Signature=abcdef0123&n=1")).toBe(
			`https://b.example/x.zip?X-Amz-Credential=AKIDEXAMPLE%2Fs3&X-Amz-Signature=${REDACTED}&n=1`,
		);
		expect(redact("see https://api.example/v1?sig=zzTop99&page=2 and https://e.example/?x=1&token=abc123")).toBe(
			`see https://api.example/v1?sig=${REDACTED}&page=2 and https://e.example/?x=1&token=${REDACTED}`,
		);
	});

	test("links without credentials are untouched", () => {
		for (const text of [
			"http://host:8080/a@b",
			"https://example.com/path?page=2&sort=asc",
			"https://example.com:8443/x",
			"ssh://git@github.com/o/r.git",
			"https://example.com/?mytoken=1",
		])
			expect(redact(text)).toBe(text);
	});

	test("credential-named field values are masked, short values and other fields stay", () => {
		const value = "correct-horse-battery-staple-99";
		for (const [field, input] of [
			["password", `{"user":"a","password":"${value}"}`],
			["passwd", `{"passwd": "${value}"}`],
			["client_secret", `{"client_secret": "${value}"}`],
			["api_key", `{"api_key": "${value}"}`],
			["apiKey", `{"apiKey": "${value}"}`],
			["secret", `{"secret": "${value}"}`],
			["form", `client_secret=${value}&grant_type=client_credentials`],
		] as const) {
			const out = redact(input);
			expect(out).not.toContain(value);
			expect(out).toContain(REDACTED);
			expect(out).toContain(field === "form" ? "grant_type" : field);
		}
		expect(redact(`{"password": "short"}`)).toBe(`{"password": "short"}`);
		expect(redact(`{"username": "${value}"}`)).toBe(`{"username": "${value}"}`);
	});

	test("short credential-named field values are masked, down to 8 chars", () => {
		expect(redact(`{"password": "s3cret-pw-99"}`)).toBe(`{"password": "${REDACTED}"}`);
		expect(redact("password=s3cret-pw-99")).toBe(`password=${REDACTED}`);
		expect(redact(`{"api_key": "short-key-123"}`)).toBe(`{"api_key": "${REDACTED}"}`);
		// Below the 8-char floor a value is not a usable credential.
		expect(redact(`{"password": "hunter2"}`)).toBe(`{"password": "hunter2"}`);
		// No field syntax, no masking.
		expect(redact("the password is hunter2")).toBe("the password is hunter2");
		// The Authorization header keeps the 16-char floor (the documented R15 residual).
		expect(redact("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic dXNlcjpwYXNz");
		expect(redact("Authorization: Bearer abcdef012345678")).toBe("Authorization: Bearer abcdef012345678");
	});

	test("credential query params are masked, the rest of the link stays", () => {
		const value = "abcdef0123456789abcdef0123456789";
		expect(redact(`https://api.example.com/v1/x?api_key=${value}&other=1`)).toBe(
			`https://api.example.com/v1/x?api_key=${REDACTED}&other=1`,
		);
		expect(redact(`https://example.com/cb?client_secret=${value}`)).toBe(
			`https://example.com/cb?client_secret=${REDACTED}`,
		);
		expect(redact(`https://example.com/x?password=${value}`)).toBe(`https://example.com/x?password=${REDACTED}`);
		expect(redact(`https://example.com/?mytoken=${value}`)).toBe(`https://example.com/?mytoken=${value}`);
	});

	test("Authorization header values are masked, the header name stays", () => {
		const basic = "dXNlcjpodW50ZXIyLXBhc3N3b3JkMTIzNDU2";
		expect(redact(`fetch failed: 401 Authorization: Basic ${basic}`)).toBe(
			`fetch failed: 401 Authorization: ${REDACTED}`,
		);
		expect(redact(`{"Authorization": "Basic ${basic}"}`)).toBe(`{"Authorization": "${REDACTED}"}`);
		expect(redact(`Proxy-Authorization: Basic ${basic}`)).toBe(`Proxy-Authorization: ${REDACTED}`);
		expect(redact("Authorization: Bearer abcdef0123456789abcdef0123456789")).toBe(`Authorization: ${REDACTED}`);
		// A Basic value under the 16-char floor is the documented residual (same floor as every other field).
		expect(redact("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic dXNlcjpwYXNz");
	});
});

describe("HTML entity and URL-encoded secret index masking (AC-3)", () => {
	const SECRET = "abc&def<ghi\"jkl'mno pqr";

	beforeEach(() => {
		clearSecretIndex();
	});

	afterEach(() => {
		clearSecretIndex();
	});

	test("masks HTML entity representations (&#39;, &#x27;, &quot;, &lt;, &gt;, &amp;)", () => {
		expect(indexSecretValue(SECRET)).toBe(true);
		const html39 = "leak abc&amp;def&lt;ghi&quot;jkl&#39;mno pqr tail";
		const html27 = "leak abc&amp;def&lt;ghi&quot;jkl&#x27;mno pqr tail";
		const redacted39 = redact(html39);
		const redacted27 = redact(html27);

		expect(redacted39).toBe(`leak ${REDACTED} tail`);
		expect(redacted27).toBe(`leak ${REDACTED} tail`);
		expect(redacted39).not.toContain("abc");
		expect(redacted39).not.toContain("ghi");
		expect(redacted39).not.toContain("mno");
		expect(redacted27).not.toContain("abc");
		expect(redacted27).not.toContain("ghi");
		expect(redacted27).not.toContain("mno");
	});

	test("masks URL-encoded representations (encodeURIComponent, + space variant, lower-case hex)", () => {
		expect(indexSecretValue(SECRET)).toBe(true);
		const urlStd = `url ${encodeURIComponent(SECRET)} end`;
		const urlPlus = `url ${encodeURIComponent(SECRET).replaceAll("%20", "+")} end`;
		const urlStrict = "url abc%26def%3Cghi%22jkl%27mno%20pqr end";
		const urlLower = "url abc%26def%3cghi%22jkl%27mno+pqr end";

		for (const input of [urlStd, urlPlus, urlStrict, urlLower]) {
			const res = redact(input);
			expect(res).toBe(`url ${REDACTED} end`);
			expect(res).not.toContain("abc");
			expect(res).not.toContain("ghi");
			expect(res).not.toContain("mno");
		}
	});
});

describe("redactThenClip", () => {
	test("clips after masking and never leaves a lone high surrogate", async () => {
		const { redactThenClip } = await import("../src/redact");
		expect(redactThenClip("xoxb-TEST-0 rest", 5)).toBe(REDACTED.slice(0, 5));
		// "a"*119 + "🎉" + tail: a UTF-16 cut at 120 lands between the pair's halves.
		const clipped = redactThenClip(`${"a".repeat(119)}🎉tail`, 120);
		expect(clipped).toBe("a".repeat(119));
		expect(clipped.charCodeAt(clipped.length - 1)).toBe("a".charCodeAt(0));
		// A pair wholly inside the budget survives whole.
		expect(redactThenClip(`${"a".repeat(118)}🎉tail`, 120)).toBe(`${"a".repeat(118)}🎉`);
		expect(redactThenClip("abc", 0)).toBe("");
		expect(redactThenClip("", 10)).toBe("");
	});

	test("redactThenClipHeadTail masks first, keeps both ends with a newline cut marker, and never splits surrogates", async () => {
		const { redactThenClipHeadTail } = await import("../src/redact");
		const res = redactThenClipHeadTail(`HEAD xoxb-TEST-0 ${"a".repeat(80)} TAIL`, 70);
		expect(res.length).toBeLessThanOrEqual(70);
		expect(res).toContain(`HEAD ${REDACTED}`);
		expect(res).not.toContain("xoxb-TEST-0");
		expect(res).toMatch(/\n…\[truncated \d+ chars\]…\n/);
		expect(res.endsWith("TAIL")).toBe(true);
		const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
		const emojiBoundary = redactThenClipHeadTail(`${"a".repeat(30)}${"😀".repeat(20)}${"b".repeat(30)}`, 75);
		expect(emojiBoundary.length).toBeLessThanOrEqual(75);
		expect(lone.test(emojiBoundary)).toBe(false);
		expect(redactThenClipHeadTail("abc", 0)).toBe("");
		expect(redactThenClipHeadTail("short", 50)).toBe("short");
	});
});

describe("redact on a long unbroken run", () => {
	test("a long run of scheme-like characters is masked in linear time and a real URL password still is", () => {
		// Before the scheme match was anchored at the start of its run, every word boundary in the run rescanned the rest of it: ~21 s at 400 KB.
		const run = "a-".repeat(200_000);
		const start = cpuNow();
		expect(redact(run)).toBe(run);
		expect(cpuNow() - start).toBeLessThan(2_000);
		const password = "hunter2-correct-horse-9";
		expect(redact(`${run} https://deploy:${password}@git.example.com/o/r.git`)).toBe(
			`${run} https://deploy:${REDACTED}@git.example.com/o/r.git`,
		);
	});

	test("a URL scheme of any length (RFC 3986 sets no limit) keeps its password masked", () => {
		for (const length of [63, 64, 65, 200]) {
			const scheme = `s${"a".repeat(length - 1)}`;
			expect(redact(`${scheme}://deploy:hunter2pass@host.example/x`)).toBe(
				`${scheme}://deploy:${REDACTED}@host.example/x`,
			);
		}
	});
});

/**
 * The cloud/forge key shapes were regrouped so each left edge is checked once per position instead of once per
 * alternative (`src/redact.ts` `CLOUD_KEY_SHAPES`). These tests pin every left/right edge of the eleven shapes and
 * compare the masking with the pre-grouping source, so a grouping that quietly widens or narrows an edge fails here.
 * Fakes only: bodies are assembled at run time and no value is a real credential.
 */
describe("cloud key edges survive the grouped lookbehind", () => {
	/** Left edge `(?<![A-Za-z0-9])`: a `_` is a boundary. */
	const ALNUM_EDGE: Array<[string, string]> = [
		["AKIA", "TESTTESTTEST0000"],
		["AIza", `Sy${"T".repeat(31)}-0`],
		["glpat-", "TEST_TEST_TEST_TEST_0"],
		["SG.", `${"T".repeat(22)}.${"U".repeat(43)}`],
		["xai-", "T".repeat(48)],
	];
	/** Left edge `(?<![A-Za-z0-9_])`: the prefix carries `_`, so a `_` on the left is part of a longer word. */
	const WORD_EDGE: Array<[string, string]> = [
		["npm_", `TEST${"0".repeat(32)}`],
		["sk_live_", `TEST${"0".repeat(20)}`],
		["rk_test_", `TEST${"0".repeat(20)}`],
		["hf_", "T".repeat(34)],
		["gsk_", "T".repeat(52)],
		["dop_v1_", "a1".repeat(32)],
	];
	const NON_WORD_LEFTS = ["", " ", "(", "'", "-", ".", "/", ":", "=", "@", "가", "\n"];
	const ALNUM_LEFTS = ["a", "Z", "0", "9"];

	test.each(ALNUM_EDGE)("%s masks at the start and after any non-alphanumeric, `_` included", (head, tail) => {
		const key = `${head}${tail}`;
		expect(redact(key)).toBe(REDACTED);
		for (const left of [...NON_WORD_LEFTS, "_"]) expect(redact(`${left}${key}`)).toBe(`${left}${REDACTED}`);
		for (const left of ALNUM_LEFTS) expect(redact(`${left}${key}`)).toBe(`${left}${key}`);
	});

	test.each(WORD_EDGE)("%s masks at the start and after a non-word character, never after `_`", (head, tail) => {
		const key = `${head}${tail}`;
		expect(redact(key)).toBe(REDACTED);
		for (const left of NON_WORD_LEFTS) expect(redact(`${left}${key}`)).toBe(`${left}${REDACTED}`);
		for (const left of [...ALNUM_LEFTS, "_"]) expect(redact(`${left}${key}`)).toBe(`${left}${key}`);
	});

	test("the right edges stay as they were: an alphanumeric tail keeps AKIA out, `_` too for AIza and SG.", () => {
		const akia = `AKIA${"TESTTESTTEST0000"}`;
		const aiza = `AIzaSy${"T".repeat(31)}-0`;
		const sg = `SG.${"T".repeat(22)}.${"U".repeat(43)}`;
		expect(redact(`${akia}x`)).toBe(`${akia}x`);
		expect(redact(`${akia}0`)).toBe(`${akia}0`);
		expect(redact(`${akia}_`)).toBe(`${REDACTED}_`);
		for (const key of [aiza, sg]) {
			expect(redact(`${key}x`)).toBe(`${key}x`);
			expect(redact(`${key}_`)).toBe(`${key}_`);
			expect(redact(`${key}-`)).toBe(`${key}-`);
			expect(redact(`${key} `)).toBe(`${REDACTED} `);
		}
	});

	test("two keys joined by a space mask as two runs; a `_` counts for AKIA but not for npm_", () => {
		const akia = `AKIA${"TESTTESTTEST0000"}`;
		const npm = `npm_TEST${"0".repeat(32)}`;
		expect(redact(`${akia} ${npm}`)).toBe(`${REDACTED} ${REDACTED}`);
		// A `_` is an edge for the alnum-edge shapes, yet it is part of the word for `npm_`: the same masking as before.
		expect(redact(`${akia}_${npm}`)).toBe(`${REDACTED}_${npm}`);
	});

	/** The pre-grouping source, kept as the oracle for the grouped edges. */
	const LEGACY_CLOUD_KEY_SHAPES =
		"(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])|(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])|(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}|(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{30,}|(?<![A-Za-z0-9_])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{20,}|(?<![A-Za-z0-9])SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_])gsk_[A-Za-z0-9]{20,}|(?<![A-Za-z0-9_])dop_v1_[0-9a-f]{32,}|(?<![A-Za-z0-9])xai-[A-Za-z0-9]{20,}";

	test("masks exactly the runs the per-alternative source masked, over every left/right edge pair", () => {
		const legacy = new RegExp(`(?:${LEGACY_CLOUD_KEY_SHAPES})`, "g");
		const rights = ["", " ", "_", "a", "Z", "0", "-", ".", "/", ":", ")", "가", "\n"];
		// No other secret shape is present, so the whole masking of these samples is the cloud rule's doing.
		for (const [head, tail] of [...ALNUM_EDGE, ...WORD_EDGE]) {
			for (const left of [...NON_WORD_LEFTS, ...ALNUM_LEFTS, "_"]) {
				for (const right of rights) {
					const text = `${left}${head}${tail}${right}`;
					const expected = text.replace(legacy, REDACTED);
					expect(redact(text)).toBe(expected);
					if (!expected.includes(REDACTED)) expect(text).toBe(redact(text)); // no leak from a widened edge
				}
			}
		}
	});

	test("a grouped edge leaks no fragment of the key it replaces", () => {
		for (const [head, tail] of ALNUM_EDGE) {
			for (const left of [...NON_WORD_LEFTS, "_"]) {
				const out = redact(`${left}${head}${tail} tail`);
				expect(out).toBe(`${left}${REDACTED} tail`);
				expect(out).not.toContain(tail.slice(0, 16));
				expect(out).not.toContain(head);
			}
		}
		for (const [head, tail] of WORD_EDGE) {
			for (const left of NON_WORD_LEFTS) {
				const out = redact(`${left}${head}${tail} tail`);
				expect(out).toBe(`${left}${REDACTED} tail`);
				expect(out).not.toContain(tail.slice(0, 16));
				expect(out).not.toContain(head);
			}
		}
	});
});

describe("maskHomePath", () => {
	test("replaces the home prefix with ~ at path boundaries", () => {
		expect(maskHomePath("/home/alice/work/app.ts", "/home/alice")).toBe("~/work/app.ts");
		expect(maskHomePath("cwd=/home/alice", "/home/alice")).toBe("cwd=~");
		expect(maskHomePath('"/home/alice/.config" and (/home/alice/bin)', "/home/alice/")).toBe('"~/.config" and (~/bin)');
	});

	test("leaves sibling user names and nested suffixes untouched", () => {
		expect(maskHomePath("/home/alice2/work", "/home/alice")).toBe("/home/alice2/work");
		expect(maskHomePath("/home/alice-dev/work", "/home/alice")).toBe("/home/alice-dev/work");
		expect(maskHomePath("/var/home/alice/work", "/home/alice")).toBe("/var/home/alice/work");
	});

	test("ignores empty or root home directories", () => {
		expect(maskHomePath("/etc/hosts", "/")).toBe("/etc/hosts");
		expect(maskHomePath("/etc/hosts", "")).toBe("/etc/hosts");
	});

	test("redact() masks both secrets and the current home directory", () => {
		const home = (process.env.HOME ?? homedir()).replace(/\/+$/, "");
		if (home.length <= 1) return;
		const fakeKey = ["sk", "0000000000000000"].join("-");
		const out = redact(`token=${fakeKey} path=${home}/work/secret.log`);
		expect(out).toBe(`token=${REDACTED} path=~/work/secret.log`);
	});
});

// The shapes as one global alternation (address, resident number, mobile, landline), the reference the scan must equal.
const REFERENCE = new RegExp(
	[
		String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+`,
		String.raw`(?<!\d)\d{6}-[1-4]\d{6}(?!\d)`,
		String.raw`(?<!\d)01[016789][- ]?\d{3,4}[- ]?\d{4}(?!\d)`,
		String.raw`(?<!\d)0[2-6]\d?[- ]\d{3,4}[- ]\d{4}(?!\d)`,
	].join("|"),
	"g",
);
const reference = (text: string): string => text.replace(REFERENCE, "[PII]");

describe("maskPersonal", () => {
	test("an address that starts where the previous match ended is still masked", () => {
		expect(maskPersonal("x@a.com+y@b.com")).toBe("[PII][PII]");
		expect(maskPersonal("a@b.c_d@e.f")).toBe("[PII][PII]");
		expect(maskPersonal("01012345678@a.bc")).toBe("[PII]");
		expect(maskPersonal("900101-1234567x@a.bc 010-1234-5678")).toBe("[PII] [PII]");
	});

	test("a long local part is masked whole, and a long run with no address is left as it is", () => {
		const local = "a".repeat(5000);
		expect(maskPersonal(`${local}@host.io`)).toBe("[PII]");
		expect(maskPersonal(`${local}@`)).toBe(`${local}@`);
		expect(maskPersonal(`${local} x@y.zz`)).toBe(`${local} [PII]`);
	});

	test("matches the one-alternation reference on seeded random text", () => {
		const pieces = [
			..."aZ01._%+-@ /\n한9é０",
			"x@y.zz",
			"01012345678",
			"010-1234-5678",
			"02-123-4567",
			"900101-1234567",
			"a@b.c",
			"@@",
			".com",
			"1234",
		];
		let seed = 151;
		const next = (): number => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed / 2 ** 32;
		};
		for (let i = 0; i < 20000; i++) {
			let text = "";
			for (let k = 1 + Math.floor(next() * 40); k > 0; k--) text += pieces[Math.floor(next() * pieces.length)];
			expect(maskPersonal(text)).toBe(reference(text));
		}
	});

	test("a long unbroken run takes linear time", () => {
		const started = cpuNow();
		for (const text of ["a".repeat(300_000), `${"1".repeat(300_000)}@`, "-.".repeat(150_000), "a@".repeat(150_000)]) {
			expect(maskPersonal(text)).toBe(text);
		}
		// The regex it replaced took about 6s for the first input alone on this size class.
		expect(cpuNow() - started).toBeLessThan(3000);
	});
});

const NOTE_LINE = "[첨부: /home/dev/.jabbu/media/inbound/1_2/doc_report.txt (text/plain)]";

describe("redactHistoricalAttachments", () => {
	test("a disk-path note keeps the name and mime, drops the handle, and says it is past material", () => {
		expect(redactHistoricalAttachments(`자료 봐줘\n${NOTE_LINE}`)).toBe(
			"자료 봐줘\n[과거 첨부: doc_report.txt (text/plain) — 현재 메시지 첨부 아님]",
		);
	});

	test("a CDN URL note loses its query and fragment, keeping the file name", () => {
		const out = redactHistoricalAttachments(
			"[첨부: https://cdn.discordapp.com/attachments/11/22/사진.png?ex=abc&is=def&hm=123 (image/png)]",
		);
		expect(out).toBe("[과거 첨부: 사진.png (image/png) — 현재 메시지 첨부 아님]");
	});

	test("a note without a mime keeps the name only", () => {
		expect(redactHistoricalAttachments("[첨부: /home/dev/x/메모.md]")).toBe(
			"[과거 첨부: 메모.md — 현재 메시지 첨부 아님]",
		);
	});

	test("parens inside a handle do not fool the mime tail", () => {
		expect(redactHistoricalAttachments("[첨부: /p/a (1).txt (text/plain)]")).toBe(
			"[과거 첨부: a (1).txt (text/plain) — 현재 메시지 첨부 아님]",
		);
	});

	test("every note in a body is redone", () => {
		const out = redactHistoricalAttachments("a\n[첨부: /p/one.txt (text/plain)]\nb\n[첨부: https://cdn/x/two.png]\nc");
		expect(out).not.toContain("/p/");
		expect(out).not.toContain("https://");
		expect(out.match(/\[과거 첨부:/g)?.length).toBe(2);
	});

	test("text without attachment notes is byte-identical, failure notices included", () => {
		const body = "본문만 있다\n[첨부 실패: 사진.png — url 없음]\n<<<quoted-abc123>>>\n인용글";
		expect(redactHistoricalAttachments(body)).toBe(body);
	});

	test("running twice changes nothing", () => {
		const once = redactHistoricalAttachments(`a\n${NOTE_LINE}\n[첨부: https://cdn/x/t.png?e=1]`);
		expect(redactHistoricalAttachments(once)).toBe(once);
	});
});

describe("replay paths wash past attachment handles", () => {
	test("a recall block carries the file name and the past marker, not the disk path", () => {
		const result = buildRecallBlock({
			text: "저번에 report 파일 준 거 봐줘",
			candidates: () => [
				{
					kind: "inbound",
					originKey: "discord/ch/1/t/2",
					threadRef: "1:2",
					createdAt: Date.UTC(2026, 11, 1, 9, 0),
					text: `report 파일 분석해줘\n${NOTE_LINE}`,
					opRef: null,
				},
			],
			freshSession: false,
			channel: "1",
			timezone: "Asia/Seoul",
		});
		if (result.block === null) throw new Error("expected a recall block");
		expect(result.block).toContain("doc_report.txt");
		expect(result.block).toContain("과거 첨부");
		expect(result.block).not.toContain("/home/dev");
		expect(result.block).not.toContain("[첨부: ");
	});

	test("a cold-resume exchange block carries the file name and the past marker, not the disk path", () => {
		const store = {
			listOriginExchanges: () => [{ question: `질문\n${NOTE_LINE}`, answer: "답", askedAt: 1_000, answeredAt: 2_000 }],
		};
		const block = coldResumeContextBlock(
			{ store, originKey: "discord:chan:1" } as never,
			{ id: 1 } as never,
			{ previousEpoch: 1, previousFile: undefined } as never,
		);
		if (block === null) throw new Error("expected a block");
		expect(block).toContain("doc_report.txt");
		expect(block).toContain("과거 첨부");
		expect(block).not.toContain("/home/dev");
		expect(block).not.toContain("[첨부: ");
	});
});

// Fake values, assembled at run time.
const FAKE = ["hunter2", "longpw"].join("");
const FAKE_PHRASE = "my long pass phrase";
const FAKE_KEY = ["Zq9vK3mXpL7w", "Rt2Bn8Hs"].join("");

describe("credential values that used to leak", () => {
	test.each([
		`SECRET_KEY=${FAKE}`,
		`secret_key: "${FAKE}"`,
		`secretKey: "${FAKE}"`,
		`MY_SECRET_KEY=${FAKE}`,
		`mySecretKey: "${FAKE}"`,
	])("a secret key name: %s", (text) => {
		expect(redact(text)).not.toContain("hunter2");
		expect(redact(redact(text))).toBe(redact(text));
	});

	test("a secret key name as a tool argument", () => {
		for (const name of ["SECRET_KEY", "secret_key", "secretKey", "MY_SECRET_KEY"])
			expect(JSON.stringify({ [name]: FAKE }, maskingReplacer())).toBe(JSON.stringify({ [name]: REDACTED }));
	});

	test.each([
		[`password=" ${FAKE}"`, `password="${REDACTED}"`],
		[`password=", ${FAKE}"`, `password="${REDACTED}"`],
		[`password=') ${FAKE}' next`, `password='${REDACTED}' next`],
	])("a value that starts with a space or punctuation: %s", (text, masked) => {
		expect(redact(text)).toBe(masked);
		expect(redact(masked)).toBe(masked);
	});

	test.each([
		[`He said "hi and password="${FAKE_PHRASE}"`, `He said "hi and password="${REDACTED}"`],
		[`echo dogs' password='${FAKE_PHRASE}'`, `echo dogs' password='${REDACTED}'`],
	])("a value behind an unmatched quote: %s", (text, masked) => {
		expect(redact(text)).toBe(masked);
		expect(redact(masked)).toBe(masked);
	});

	test("a quoted value over several lines is masked to its closing quote, within a bound", () => {
		expect(redact(`password="line1\nline2 ${FAKE}" next`)).toBe(`password="${REDACTED}" next`);
		expect(redact(`password="line1\r\nline2 ${FAKE}"`)).toBe(`password="${REDACTED}"`);
		const far = `password="unclosed value\n${"plain line\n".repeat(60)}say "done"`;
		expect(redact(far)).toBe(far.replace("unclosed value", REDACTED));
	});

	test.each([
		`GH_TOKEN=$OTHER_TOKEN"${FAKE}"`,
		`GH_TOKEN=$OTHER_TOKEN,${FAKE}`,
		`GH_TOKEN=$OTHER_TOKEN"${FAKE}`,
		`GH_TOKEN="$OTHER_TOKEN"${FAKE}`,
		`GH_TOKEN=$(cat /run/token.txt),${FAKE}`,
		`GH_TOKEN=\${OTHER_TOKEN}'${FAKE}' run`,
	])("text glued to a reference masks the whole value: %s", (text) => {
		expect(redact(text)).not.toContain("hunter2");
		expect(redact(redact(text))).toBe(redact(text));
	});

	test("a reference followed by the next field of the text around it stays", () => {
		for (const text of [
			'{"GH_TOKEN":"$OTHER_TOKEN","page":2}',
			'{"command":"GH_TOKEN=$OTHER_TOKEN","page":2}',
			'{"a":{"GH_TOKEN":"$OTHER_TOKEN"},"b":1}',
			"run GH_TOKEN=$OTHER_TOKEN, then stop",
		])
			expect(redact(text)).toBe(text);
	});

	test.each([
		`password="abc api_key="${FAKE_KEY}"`,
		`password="abc api_key="${FAKE_KEY}`,
		`password="abc apiToken="${FAKE_KEY}"`,
		`password="abc DB_PASSWORD=" ${FAKE_KEY}"`,
	])("a quote that opens the next value closes nothing: %j", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain("Zq9v");
		expect(masked).not.toContain("abc");
		expect(redact(masked)).toBe(masked);
	});

	test("an unclosed value ends with its line when the next field opens below it", () => {
		expect(redact(`password="abc\napi_key="${FAKE_KEY}"`)).toBe(`password="abc\napi_key="${REDACTED}"`);
		expect(redact(`api_key="it's\n  "client_secret": "${FAKE}",`)).not.toContain("hunter2");
		expect(redact(`DB_PASSWORD="\${OTHER}\nauthorization:\n  "DB_PASSWORD": "${FAKE}",`)).not.toContain("hunter2");
	});

	test("a value that merely ends in a credential name closes where it did", () => {
		expect(redact(`password="see the api_key=" && echo "done"`)).toBe(`password="${REDACTED}" && echo "done"`);
		expect(redact('{"password": "Enter password: ", "user": "kim"}')).toBe(
			`{"password": "${REDACTED}", "user": "kim"}`,
		);
	});
});

describe("a credential name that stands where a value would", () => {
	test.each([
		`secret_key:\n  password: ${FAKE}`,
		`secret_key:\n  password: "${FAKE}"`,
		`SECRET_KEY=password: ${FAKE}`,
		`SECRET_KEY=apiToken="${FAKE}"`,
		`api_key=api_key= password: ${FAKE}`,
		`api_key=apiToken="password": ${FAKE}`,
		`GH_TOKEN=$(cat x)<${FAKE}`,
	])("the value behind the inner name is masked: %j", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain("hunter2");
		expect(redact(masked)).toBe(masked);
	});

	test("a value that only ends like a name is still a value", () => {
		expect(redact("password=MyPassword=")).toBe(`password=${REDACTED}`);
		expect(redact("password=MyPassword= next")).toBe(`password=${REDACTED} next`);
	});
});

describe("credential values after review", () => {
	test.each([
		"password=dev_password: authentication failed",
		"DB_PASSWORD=prod-db-secret: connection refused",
		"password=dev-api-key: denied",
	])("a value that ends like a name before a colon is masked: %s", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain(/=(\S+):/.exec(text)?.[1] ?? "");
		expect(redact(masked)).toBe(masked);
	});

	test.each([
		`SECRET_KEY=\nS3_ACCESS_KEY="${FAKE}"`,
		`SECRET_KEY=\nSESSION_COOKIE="${FAKE}"`,
		`SECRET_KEY=\nOAUTH2_CLIENT_SECRET='${FAKE}'`,
		`secret_key:\n  dbPassword: "${FAKE}"`,
		`secret_key:\n  "db_password": "${FAKE}"`,
		`{secretKey:{dbPassword:'${FAKE}'}}`,
		`{secretKey:{dbPassword: ${FAKE}}}`,
		`secret=\n{X-Auth-Token:"${FAKE}"}`,
		`secret_key:\n  spring.datasource.password: "${FAKE}"`,
		`access_token="unclosed\nauthorization:\n  "DB1_PASSWORD": "${FAKE}",`,
	])("an empty or parent field does not take the next field's name: %j", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain("hunter2");
		expect(redact(masked)).toBe(masked);
	});

	test.each([
		`apiToken="+${FAKE}`,
		`apiToken="+${FAKE}"/a`,
		`password="+my ${FAKE}\nb"`,
		`run('password=${FAKE}secret=')`,
		`it was dogs' password="'(${FAKE}"`,
		`+SECRET_KEY=\n+DB_PASSWORD="${FAKE}"`,
		`SECRET_KEY=\n#DB_PASSWORD="${FAKE}"`,
		`.env:1:SECRET_KEY=\n.env:2:DB_PASSWORD="${FAKE}"`,
		`secret_key: [{password: "${FAKE}"}]`,
		`SECRET_KEY=;DB_PASSWORD="${FAKE}"`,
		`SECRET_KEY:\nX-Auth-Token=\${OTHER}${FAKE}`,
		`SECRET_KEY=\nAuthorization=Bearer Zq1${FAKE};`,
		`secret="unclosed\napiToken="+${FAKE} next`,
	])("a value near another name or quote is masked: %j", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain("hunter2");
		expect(redact(masked)).toBe(masked);
	});

	test.each([
		'login failed for password=dev_password: "authentication failed"',
		'{"log":"bad password=dev_password:"}',
		'password:\n"dev_password: x"',
	])("a value that ends like a name before a quote is masked: %j", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain("dev_password");
		expect(redact(masked)).toBe(masked);
	});

	test.each([
		`password=" ${FAKE}"을 쓰세요`,
		`He said "hi and password="${FAKE_PHRASE}"라고 했다`,
		`echo dogs' password='${FAKE_PHRASE}'로`,
	])("a particle right after the closing quote: %s", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain("hunter2");
		expect(masked).not.toContain(FAKE_PHRASE);
		expect(redact(masked)).toBe(masked);
	});

	test.each([
		`SECRET_KEY=$OTHER_TOKEN"${FAKE}"`,
		`password=$OTHER_TOKEN"${FAKE}"`,
		`api_key=$OTHER_TOKEN,${FAKE}`,
		`GH_TOKEN=$OTHER_TOKEN,"${FAKE}"`,
		`GH_TOKEN="$OTHER_TOKEN","${FAKE}"`,
	])("text glued to a reference is masked under every name: %s", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain("hunter2");
		expect(redact(masked)).toBe(masked);
	});

	test.each([
		"  DB_PASSWORD: $(POSTGRES_PASSWORD)",
		"  GH_TOKEN: $(cat /run/token.txt)",
		'{"argv":["env","GH_TOKEN=$OTHER_TOKEN","gh","pr"]}',
		'`GH_TOKEN="$OTHER_TOKEN"`',
		'GH_TOKEN="$OTHER_TOKEN"을 쓴다',
		'{GH_TOKEN:"$OTHER_TOKEN",page:2}',
		'url+"?accessToken="+encodeURIComponent(t)+"&user="+id',
		`rg 'password="' src\nsrc/a.ts:10: const x = 1\nsrc/b.ts:11: say "hello"`,
	])("text without a secret stays: %j", (text) => {
		expect(redact(text)).toBe(text);
	});
});

describe("source code under a credential name", () => {
	test.each([
		"const AUTH_TOKEN = crypto.randomUUID();",
		"const DB_PASSWORD = process.env.DB_PASSWORD;",
		"const apiKey = process.env.API_KEY;",
		"  apiKey: config.apiKey,",
		"let SERVICE_TOKEN = Bun.env.SERVICE_TOKEN",
		"var password = import.meta.env.PASSWORD;",
		"const api_key = this.options.apiKey;\nnext()",
		"const DB_PASSWORD = null;",
		"const secret = await load();",
	])("an expression that holds no value stays: %s", (text) => {
		expect(redact(text)).toBe(text);
	});

	test.each([
		`const apiKey = process.env.API_KEY ?? "${FAKE}";`,
		`const apiKey = process.env.API_KEY || "${FAKE}"`,
		`const apiKey = process.env.API_KEY"${FAKE}"`,
		`const apiKey = process.env.API_KEY;"${FAKE}"`,
		`const apiKey = process.env.API_KEY;${FAKE}`,
		`const TOKEN_KEY_PASSWORD = foo() + "${FAKE}";`,
		`const AUTH_TOKEN = decode("${FAKE}");`,
		`const AUTH_TOKEN = decode(\`${FAKE}\`);`,
		`const AUTH_TOKEN = decode(${FAKE});`,
		`const AUTH_TOKEN = decode("a, b; c", "${FAKE}");`,
		`const AUTH_TOKEN = /${FAKE}/;`,
		`const AUTH_TOKEN = ${"a".repeat(600)} + "${FAKE}";`,
		`  apiKey: config.apiKey || "${FAKE}",`,
		`  apiKey: decode("${FAKE}"),`,
		`const x = 1; DB_PASSWORD=${FAKE}()`,
		`password: ${FAKE}(x)`,
		"DB_PASSWORD=hunter2.db_password",
		"const x = 1; DB_PASSWORD=config.db_password",
		"apiKey=process.env.hunter2",
		"const apiKey = config.hunter2;",
	])("anything more is masked: %s", (text) => {
		const masked = redact(text);
		expect(masked).not.toContain("hunter2");
		expect(masked).not.toContain("config.db_password");
		expect(redact(masked)).toBe(masked);
	});

	test("another credential on the same line is still masked", () => {
		expect(redact(`const apiKey = process.env.API_KEY; const password = "${FAKE}";`)).toBe(
			`const apiKey = process.env.API_KEY; const password = "${REDACTED}";`,
		);
	});
});

describe("masking repeated quotes and names stays proportional", () => {
	test.each([
		'password=" x" ',
		'say "hi password="my pass" ',
		'password="abc\n',
		'password="a api_key="b" ',
		"GH_TOKEN=$X,y ",
		"const api_key = foo(a) ",
		"const api_key = a ",
	])("%j", (unit) => {
		const text = unit.repeat(Math.ceil(100_000 / unit.length));
		const started = cpuNow();
		redact(text);
		redact(text + text);
		expect(cpuNow() - started).toBeLessThan(2_000);
	});
});

describe("Authorization schemes, arrays, and HAR/Postman header objects", () => {
	const SECRET = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";

	const nested = (value: unknown, depth: number): string => {
		let text = JSON.stringify(value);
		for (let i = 0; i < depth; i++) text = JSON.stringify({ output: text });
		return text;
	};

	test.each(["Token", "Bot", "ApiKey", "OAuth", "Hawk"])("bare Authorization %s is masked", (scheme) => {
		expect(redact(`Authorization: ${scheme} ${SECRET}`)).toBe(`Authorization: ${REDACTED}`);
		expect(redact(`Proxy-Authorization: ${scheme} ${SECRET}`)).toBe(`Proxy-Authorization: ${REDACTED}`);
		// Values under the 16-char floor after stripping the scheme stay unmasked.
		expect(redact(`Authorization: ${scheme} short1234567890`)).toBe(`Authorization: ${scheme} short1234567890`);
	});

	test.each(["Bearer ", "Token ", "Basic ", 'Digest username="al\\ice", response="', ""])(
		"quoted, array, and HAR/Postman Authorization values (%j) mask at every depth",
		(scheme) => {
			const value = scheme + SECRET + (scheme.startsWith("Digest") ? '"' : "");
			const dump = {
				headersObj: { Authorization: value },
				model: "example",
				headers: [
					{ name: "Host", value: "api.example.com" },
					{ name: "Authorization", value },
					{ value, comment: "a } b", name: "proxy-authorization" },
					{ key: "Authorization", description: { name: "x" }, value },
				],
				vary: ["Authorization"],
				multiValueHeaders: [
					{ name: "Authorization", value: [`Bearer ${SECRET}`, `Token ${SECRET}`] },
					{ Authorization: [`Bearer ${SECRET}`, `Token ${SECRET}`] },
				],
			};
			for (const depth of [0, 1, 2]) {
				const masked = redact(nested(dump, depth));
				expect(masked).not.toContain(SECRET);
				expect(redact(masked)).toBe(masked);
				let parsed: unknown = JSON.parse(masked);
				for (let i = 0; i < depth; i++) parsed = JSON.parse((parsed as { output: string }).output);
				const restored = parsed as typeof dump;
				expect(restored.headersObj.Authorization).toBe(REDACTED);
				expect(restored.headers[0]).toEqual(dump.headers[0]);
				expect(restored.headers[1]?.value).toBe(REDACTED);
				expect(restored.headers[2]?.value).toBe(REDACTED);
				expect(restored.headers[3]?.value).toBe(REDACTED);
				expect(restored.multiValueHeaders[0]?.value).toEqual([REDACTED, REDACTED]);
				expect(restored.multiValueHeaders[1]?.Authorization).toEqual([REDACTED, REDACTED]);
				expect(restored.model).toBe("example");
				expect(restored.vary).toEqual(["Authorization"]);
			}
			const viaReplacer = JSON.parse(JSON.stringify(dump, maskingReplacer())) as typeof dump;
			expect(viaReplacer.headers[0]).toEqual(dump.headers[0]);
			expect(viaReplacer.headers[1]?.value).toBe(REDACTED);
			expect(viaReplacer.headers[2]?.value).toBe(REDACTED);
			expect(viaReplacer.headers[3]?.value).toBe(REDACTED);
			expect(viaReplacer.multiValueHeaders[0]?.value).toEqual([REDACTED, REDACTED]);
			expect(viaReplacer.multiValueHeaders[1]?.Authorization).toEqual([REDACTED, REDACTED]);
		},
	);

	test.each([
		`{"name": "Host", "value": "${SECRET}"}, {"name": "Authorization"}`,
		`{"name": "Authorization", "description": "Send ${SECRET}"}`,
		`{"name": "Authorization", "value": "Bearer \${API_TOKEN}"}`,
		'{"vary": ["Authorization"]}',
		"refresh_token: token invalidated",
	])("non-credential Authorization/token text stays: %s", (text) => {
		expect(redact(text)).toBe(text);
	});

	test("repeated HAR Authorization objects stay linear", () => {
		const crafted = '{"name":"Authorization","x":"'.repeat(5000);
		const started = cpuNow();
		redact(crafted);
		redact(`${"{".repeat(5000)}{"name":"Authorization"`);
		expect(cpuNow() - started).toBeLessThan(1_000);
	});
});

describe("indexEphemeralSecretValue ring eviction and permanence", () => {
	beforeEach(() => clearSecretIndex());
	afterEach(() => clearSecretIndex());

	test("evicts oldest ephemeral entry past limit while keeping shared windows and permanent secrets", () => {
		const shared = "SHARED_PREFIX_01234567";
		const perm = "PERM_SECRET_0000111122223333";
		const e1 = `${shared}_ONE_AAAA`;
		const e2 = `${shared}_TWO_BBBB`;
		const e3 = "THIRD_UNIQUE_999988887777";
		expect(indexSecretValue(perm)).toBe(true);
		expect(indexEphemeralSecretValue(e1, 2)).toBe(true);
		expect(indexEphemeralSecretValue(e2, 2)).toBe(true);
		expect(redact(e1)).toBe(REDACTED);
		expect(redact(e2)).toBe(REDACTED);
		expect(redact(perm)).toBe(REDACTED);

		// Adding e3 evicts e1; shared window stays because e2 still holds a ref, perm never evicts.
		expect(indexEphemeralSecretValue(e3, 2)).toBe(true);
		expect(redact("ONE_AAAA")).toBe("ONE_AAAA");
		expect(redact(e1)).not.toContain(shared);
		expect(redact(e2)).toBe(REDACTED);
		expect(redact(e3)).toBe(REDACTED);
		expect(redact(perm)).toBe(REDACTED);
		expect(indexEphemeralSecretValue("short", 2)).toBe(false);
		expect(indexEphemeralSecretValue(e3, 0)).toBe(false);
	});
});
