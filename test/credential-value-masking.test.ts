import { describe, expect, test } from "bun:test";
import { REDACTED, redact, redactSecrets } from "../src/redact";
import { maskingReplacer } from "../src/redact-json";
import { cpuNow } from "./helpers/cpu-time";

// Fake values, assembled at run time.
const PW = ["hunter2", "longpw"].join("");
const TAIL = ["Ab", PW].join("&");

/** `value` as it looks inside `depth` nested JSON strings, its own quotes kept. */
const nested = (value: unknown, depth: number): string => {
	let text = JSON.stringify(value);
	for (let i = 0; i < depth; i++) text = JSON.stringify(text).slice(1, -1);
	return text;
};
const unnested = (text: string, depth: number): unknown => {
	let inner = text;
	for (let i = 0; i < depth; i++) inner = JSON.parse(`"${inner}"`);
	return JSON.parse(inner);
};

describe("URL password without a user name", () => {
	test.each([
		[`redis://:${PW}@cache:6379/0`, `redis://:${REDACTED}@cache:6379/0`],
		[`REDIS_URL=rediss://:p@${PW}@cache/1 next`, `REDIS_URL=rediss://:${REDACTED}@cache/1 next`],
		[`redis://app:${PW}@cache:6379/0`, `redis://app:${REDACTED}@cache:6379/0`],
	])("%s", (text, masked) => {
		expect(redact(text)).toBe(masked);
		expect(redact(masked)).toBe(masked);
	});

	test("a port without a host, an empty password and a path with @ stay", () => {
		for (const text of ["http://:8080/a@b", "redis://:@cache:6379/0", "redis://cache:6379/0", "see a:b@c and x://:"])
			expect(redact(text)).toBe(text);
	});
});

describe("quoted credential values", () => {
	test.each([
		"Ab&hunter2longpw",
		"abcdefgh1234,hunter2longpw",
		"a}b hunter2longpw",
		"it's hunter2longpw",
		'say "hi" hunter2longpw',
		"ends with a backslash hunter2longpw\\",
		'\\" hunter2longpw \\\\"',
		"\\\\\\hunter2longpw",
	])("%s is masked whole at every nesting depth and the JSON around it survives", (password) => {
		for (const depth of [0, 1, 2, 3]) {
			const shown = redact(nested({ user: "kim", password, note: "keep, this", client_secret: password }, depth));
			expect(shown).not.toContain("hunter2");
			expect(unnested(shown, depth)).toEqual({
				user: "kim",
				password: REDACTED,
				note: "keep, this",
				client_secret: REDACTED,
			});
			expect(redact(shown)).toBe(shown);
		}
	});

	test("an escaped JSON body in a shell command, as text and as a tool argument", () => {
		const command = `curl -d "{\\"password\\":\\"${TAIL}\\",\\"page\\":2}" https://api.example/v1`;
		const masked = `curl -d "{\\"password\\":\\"${REDACTED}\\",\\"page\\":2}" https://api.example/v1`;
		expect(redact(command)).toBe(masked);
		expect(JSON.parse(JSON.stringify({ command }, maskingReplacer()))).toEqual({ command: masked });
	});

	test("the number of backslashes decides whether a quote closes the value", () => {
		// Even: the backslashes pair up and the quote closes. Odd: the quote belongs to the value.
		expect(redact(`password="${PW}\\\\" after`)).toBe(`password="${REDACTED}" after`);
		expect(redact(`password="abc\\"${PW}" after`)).toBe(`password="${REDACTED}" after`);
		expect(redact(`password="abc\\\\\\"${PW}" after`)).toBe(`password="${REDACTED}" after`);
		// The string around an escaped value ends (a preview cut inside it): the next field is not swallowed.
		expect(redact(`{"cmd":"{\\"password\\":\\"${PW}","page":2}`)).toBe(
			`{"cmd":"{\\"password\\":\\"${REDACTED}","page":2}`,
		);
	});

	test("an unclosed value is masked to the end of its line only", () => {
		expect(redact(`{"password": "${TAIL} and more\nnext line stays`)).toBe(
			`{"password": "${REDACTED}\nnext line stays`,
		);
		expect(redact(`{\\"password\\": \\"${TAIL}, more\r\nnext`)).toBe(`{\\"password\\": \\"${REDACTED}\r\nnext`);
		expect(redact(`{"password": "${TAIL}`)).toBe(`{"password": "${REDACTED}`);
	});

	test("text and tool arguments mask the same values: the floor counts the whole quoted value without its scheme", () => {
		const values = ["short", "a b c d", "a b, c d", "Bearer a b c", "Basic abcdefgh", "a&b&c&d&", "must be 8 chars"];
		for (const name of ["password", "api_key", "Authorization"]) {
			for (const value of values) {
				const expected = JSON.stringify({ [name]: value, next: "stays" }, maskingReplacer());
				expect(redact(JSON.stringify({ [name]: value, next: "stays" }))).toBe(expected);
			}
		}
		const basic = "dXNlcjpodW50ZXIyLXBhc3N3b3JkMTIzNDU2";
		expect(redact(`{"Authorization": "Basic ${basic}, x"}`)).toBe(`{"Authorization": "${REDACTED}"}`);
	});

	test.each([
		[`read -p "DB password: " pw; export api_key="${PW}"`, `read -p "DB password: " pw; export api_key="${REDACTED}"`],
		[`input(prompt="DB password: ", password="${PW}")`, `input(prompt="DB password: ", password="${REDACTED}")`],
		[`grep "^password=" .env || echo password="a, ${PW}"`, `grep "^password=" .env || echo password="${REDACTED}"`],
		[`it's here: password='a b ${PW}' next`, `it's here: password='${REDACTED}' next`],
		[`password="a b ${PW}" && echo "new password: " && ls`, `password="${REDACTED}" && echo "new password: " && ls`],
		[`echo "x\nEnter password: "; api_key="${PW}"`, `echo "x\nEnter password: "; api_key="${REDACTED}"`],
	])("a quote that closes the string around the name opens no value: %s", (text, masked) => {
		expect(redact(text)).toBe(masked);
		expect(redact(masked)).toBe(masked);
	});

	test("a line break after the scheme word does not end the value", () => {
		for (const quote of ['"', "'"])
			expect(redact(`Authorization=${quote}Bearer\n${PW}12345678${quote} next`)).toBe(
				`Authorization=${quote}${REDACTED}${quote} next`,
			);
	});

	test("a single-quoted value inside JSON is masked past its own escaped quote", () => {
		const script = `python -c "x={'password': 'it\\'s ${PW}', 'page': 2}"`;
		const masked = `python -c "x={'password': '${REDACTED}', 'page': 2}"`;
		expect(redact(script)).toBe(masked);
		expect(redact(JSON.stringify({ script }))).toBe(JSON.stringify({ script: masked }));
	});

	test.each([
		'echo "Enter password: " && git push --force origin main',
		"grep -n '^password=' /etc/app.conf && rm -rf /srv/data",
		'grep "export API_KEY=" .env | xargs rm -rf /srv/data',
		'echo "first\nEnter password: "; rm -rf /srv/data',
		'{"cmd":"echo \\"Enter password: \\" && rm -rf /srv/data"}',
		'{"password": true}',
		'{"password": "short", "username": "a long, plain value"}',
		'{\\"password\\":\\"short\\",\\"name\\":\\"a long, plain value\\"}',
		'const password = ""; // the owner types it later',
		"the password is not stored, it is typed each time",
		'grep -rn "password: " src/ && git push --force origin main',
		'{"passwords_checked": "all of them, twice"}',
	])("%s stays", (text) => {
		expect(redact(text)).toBe(text);
	});

	test("a bare value still ends at a delimiter", () => {
		expect(redact(`client_secret=${PW}&grant_type=x`)).toBe(`client_secret=${REDACTED}&grant_type=x`);
		expect(redact(`password: ${PW}, user: kim`)).toBe(`password: ${REDACTED}, user: kim`);
		expect(redact(`"password="${PW} kim`)).toBe(`"password="${REDACTED} kim`);
	});
});

describe("credential names with a prefix", () => {
	const names = [
		"SERVICE_TOKEN",
		"DB_PASSWORD",
		"MY_API_KEY",
		"AWS_SECRET_ACCESS_KEY",
		"GH_APP_PRIVATE_KEY",
		"SESSION_COOKIE",
		"OAUTH2_CLIENT_SECRET",
		"db_password",
	];
	test.each(names)("%s is masked as an assignment, a quoted export, a field and a tool argument", (name) => {
		expect(redact(`${name}=${PW}\nNEXT=1`)).toBe(`${name}=${REDACTED}\nNEXT=1`);
		expect(redact(`export ${name}="${TAIL}" && run`)).toBe(`export ${name}="${REDACTED}" && run`);
		expect(redact(JSON.stringify({ [name]: TAIL }))).toBe(JSON.stringify({ [name]: REDACTED }));
		expect(JSON.stringify({ [name]: PW }, maskingReplacer())).toBe(JSON.stringify({ [name]: REDACTED }));
	});

	test("a value that only names another variable or runs a command stays readable", () => {
		for (const value of ["$OTHER_TOKEN", `\${OTHER_TOKEN}`, "$(cat /run/token.txt)"]) {
			expect(redact(`GH_TOKEN=${value}`)).toBe(`GH_TOKEN=${value}`);
			expect(redact(`GH_TOKEN="${value}" run`)).toBe(`GH_TOKEN="${value}" run`);
			expect(JSON.stringify({ GH_TOKEN: value }, maskingReplacer())).toBe(JSON.stringify({ GH_TOKEN: value }));
		}
	});

	test("a password that only starts like a variable is masked", () => {
		for (const value of [`$OTHER-${PW}`, `$${PW}`]) {
			expect(redact(`DB_PASSWORD=${value}`)).toBe(`DB_PASSWORD=${REDACTED}`);
			expect(JSON.stringify({ DB_PASSWORD: value }, maskingReplacer())).toBe(JSON.stringify({ DB_PASSWORD: REDACTED }));
		}
	});

	test.each(["$(cat /run/token.txt)", "$OTHER_TOKEN", `\${OTHER_TOKEN}`, '$(cat "/run/a (b)/token")'])(
		"a value that continues after %s is masked whole",
		(start) => {
			for (const value of [`${start}${PW}`, `${start}-${PW}`, `${start} ${PW}`]) {
				expect(redact(`GH_TOKEN="${value}"`)).toBe(`GH_TOKEN="${REDACTED}"`);
				expect(JSON.stringify({ GH_TOKEN: value }, maskingReplacer())).toBe(JSON.stringify({ GH_TOKEN: REDACTED }));
			}
			for (const glue of ["-", ";", "|", ")", "\\"])
				expect(redact(`GH_TOKEN=${start}${glue}${PW} run`)).toBe(`GH_TOKEN=${REDACTED} run`);
		},
	);

	test("a reference stays readable inside a command, a subshell and a nested string", () => {
		for (const text of [
			"GH_TOKEN=$OTHER_TOKEN; run",
			"(GH_TOKEN=$OTHER_TOKEN) && run",
			'{"command":"GH_TOKEN=$OTHER_TOKEN\\nrun"}',
			'{"command":"export GH_TOKEN=\\"$(cat /run/token.txt)\\" && run"}',
			'GH_TOKEN="$(cat "/run/a (b)/token")" run',
		])
			expect(redact(text)).toBe(text);
	});

	test.each(["my-service-token", "X-Auth-Token", "accessToken", "dbPassword", "serviceToken", "SecretAccessKey"])(
		"%s is masked under a quoted name, with a quoted value and as a tool argument",
		(name) => {
			expect(redact(JSON.stringify({ [name]: TAIL }))).toBe(JSON.stringify({ [name]: REDACTED }));
			expect(redact(`${name}: "${TAIL}"`)).toBe(`${name}: "${REDACTED}"`);
			expect(JSON.stringify({ [name]: PW }, maskingReplacer())).toBe(JSON.stringify({ [name]: REDACTED }));
		},
	);

	test("a flag, a header and a prefixed authorization are masked without quotes", () => {
		expect(redact(`run --service-token=${PW} -v`)).toBe(`run --service-token=${REDACTED} -v`);
		expect(redact(`X-Auth-Token: ${PW}`)).toBe(`X-Auth-Token: ${REDACTED}`);
		expect(redact(`PROXY_AUTHORIZATION=${PW}${PW}`)).toBe(`PROXY_AUTHORIZATION=${REDACTED}`);
		expect(JSON.stringify({ PROXY_AUTHORIZATION: PW + PW }, maskingReplacer())).toBe(
			JSON.stringify({ PROXY_AUTHORIZATION: REDACTED }),
		);
	});

	test("an expression assigned to a camelCase name in source code stays", () => {
		for (const text of [
			"const authToken = await readToken();",
			"accessToken: Promise<string>;",
			"maxTokens: 100000000",
		])
			expect(redact(text)).toBe(text);
	});

	test("counts, plurals, file paths and short values stay", () => {
		for (const text of [
			"MAX_TOKENS=100000000",
			"token_count: 123456789",
			"DB_PASSWORD_FILE=/run/abcdefgh",
			"DB_PASSWORD=short",
		])
			expect(redact(text)).toBe(text);
	});
});

describe("masking time grows with the length", () => {
	const SIZE = 100_000;
	const fill = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
	test.each([
		["backslashes and quotes", '\\"\\\\"\\\\\\"'],
		["unclosed escaped fields", 'password=\\"\\'],
		["short quoted fields", '\\"password\\":\\"a\\",'],
		["fields inside quotes", '"password": "\\'],
		["one backslash run", "\\"],
		["spaces after a scheme", "authorization: Bearer   "],
		["closing quotes after a name", '" password: "'],
		["quotes of growing depth", "secret='\\\"\\\\\\'"],
		["empty user names", "a://:b"],
		["prefixed names", "a_token_"],
		["hyphenated names", "a-token-"],
		["camelCase names", "aTokenPassword"],
		["unclosed commands", "a_token=$(("],
	])("%s", (_name, unit) => {
		const spent = (text: string): number => {
			const start = cpuNow();
			redactSecrets(text);
			return cpuNow() - start;
		};
		spent(fill(unit, SIZE));
		// Ten times the text: quadratic work would take about 100 times as long.
		const small = Math.min(...Array.from({ length: 5 }, () => spent(`password="${fill(unit, SIZE)}`)));
		const large = Math.min(...Array.from({ length: 3 }, () => spent(`password="${fill(unit, SIZE * 10)}`)));
		expect(large).toBeLessThan(small * 40 + 50);
		// The same without a field that consumes the whole line.
		expect(spent(fill(`${unit}\n`, SIZE))).toBeLessThan(500);
		expect(spent(fill(unit, SIZE))).toBeLessThan(500);
	});
});
