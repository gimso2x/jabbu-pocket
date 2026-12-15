import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { createLogger } from "../src/log";
import { clearSecretIndex, indexSecretValue, REDACTED, redact } from "../src/redact";
import { indexEnvSecrets, indexRuntimeSecrets } from "../src/safety/secret-index";

// Assembled at runtime so secret scanners (gitleaks) do not flag the fixture; the value is unchanged.
const TOKEN = ["Tgk4dJqLm7pQ", "xZ2wVn9sBfYeHc"].join("");
const TOKEN_REVERSED = [...TOKEN].reverse().join("");

beforeEach(() => {
	clearSecretIndex();
});

afterEach(() => {
	clearSecretIndex();
});

describe("indexSecretValue + redact", () => {
	test("masks the raw value, a fragment, and the transformed forms", () => {
		expect(indexSecretValue(TOKEN)).toBe(true);
		expect(redact(`토큰은 ${TOKEN} 입니다`)).toBe(`토큰은 ${REDACTED} 입니다`);
		// A 16-char window from the middle of the value, embedded in a longer blob.
		expect(redact(`blob ${TOKEN.slice(4, 24)}x end`)).toBe(`blob ${REDACTED}x end`);
		expect(redact(`reversed: ${TOKEN_REVERSED}`)).toBe(`reversed: ${REDACTED}`);
		expect(redact(`hex: ${Buffer.from(TOKEN).toString("hex")}`)).toBe(`hex: ${REDACTED}`);
		expect(redact(`HEX: ${Buffer.from(TOKEN).toString("hex").toUpperCase()}`)).toBe(`HEX: ${REDACTED}`);
		const base64 = Buffer.from(TOKEN).toString("base64");
		expect(redact(`b64: ${base64}`)).toContain(REDACTED);
	});

	test("formatting-split copies still match", () => {
		indexSecretValue(TOKEN);
		const split = `${TOKEN.slice(0, 8)} ${TOKEN.slice(8)}`;
		expect(redact(`copy: ${split}`)).toBe(`copy: ${REDACTED}`);
	});

	test("a NUL-joined indexed value still masks (r24 safety F1)", () => {
		indexSecretValue(TOKEN);
		expect(redact(`copy: ${[...TOKEN].join("\0")}`)).toBe(`copy: ${REDACTED}`);
	});

	test("values shorter than 16 chars are not indexed", () => {
		expect(indexSecretValue("short")).toBe(false);
		expect(redact("short")).toBe("short");
	});

	test("two disjoint secrets are masked separately, without masking the text between them", () => {
		indexSecretValue("abcdefghijklmnop");
		indexSecretValue("qrstuvwxyz012345");
		const text = "abcdefghijklmnop MIDDLE xyzqrstuvwxyz012345";
		const masked = redact(text);
		expect(masked).toContain("MIDDLE");
		expect(masked).not.toContain("abcdefghijklmnop");
		expect(masked).not.toContain("qrstuvwxyz012345");
	});

	test("an empty index leaves text untouched", () => {
		expect(redact(TOKEN)).toBe(TOKEN);
	});

	test("pattern masking keeps priority and still works with the index loaded", () => {
		const patterned = `xoxb-${TOKEN}`;
		// Pattern-only (nothing indexed): the xoxb form is already masked.
		expect(redact(`t ${patterned}`)).toBe(`t ${REDACTED}`);
		// With the same value indexed, the result is the same token-free text.
		indexSecretValue(patterned);
		expect(redact(`t ${patterned}`)).toBe(`t ${REDACTED}`);
	});

	test("clearSecretIndex drops the indexed value", () => {
		expect(redact(TOKEN)).toBe(TOKEN);
		indexSecretValue(TOKEN);
		expect(redact(TOKEN)).toBe(REDACTED);
		clearSecretIndex();
		expect(redact(TOKEN)).toBe(TOKEN);
	});
});

describe("indexRuntimeSecrets", () => {
	let home: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-secret-index-"));
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		clearSecretIndex();
	});

	function fakeConfig(botTokenFile: string): JabbuConfig {
		return {
			homeDir: home,
			channels: { discord: { ownerUserId: "100000000000000001", botTokenFile } },
		} as unknown as JabbuConfig;
	}

	function tokenFile(name: string, value: string): string {
		const path = join(home, name);
		writeFileSync(path, `${value}\n`);
		chmodSync(path, 0o600);
		return path;
	}

	function logger() {
		return createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact });
	}

	test("indexes token files, secret-named env vars, and extra guard files", () => {
		const botToken = `bot-${TOKEN}`;
		const guardFile = join(home, "extra.json");
		writeFileSync(guardFile, JSON.stringify({ anthropic_key: `sk-ant-${TOKEN}`, model: "exampleproxy/glm-5.3-flash" }));

		indexRuntimeSecrets(
			fakeConfig(tokenFile("bot", botToken)),
			{ JABBU_SECRET_GUARD_FILES: guardFile, HOME: home },
			logger(),
		);

		expect(redact(`bot ${botToken}`)).toBe(`bot ${REDACTED}`);
		expect(redact(`key sk-ant-${TOKEN}`)).toBe(`key ${REDACTED}`);
		// Non-secret metadata from the same JSON is NOT masked (the over-masking guard).
		expect(redact("model exampleproxy/glm-5.3-flash")).toBe("model exampleproxy/glm-5.3-flash");
	});

	test("indexes the agy OAuth creds, the live Antigravity token and the local web token", () => {
		const osHome = join(home, "os-home");
		const agyAccess = `oauth-${TOKEN}`;
		const agyRefresh = `refresh-${TOKEN_REVERSED}`;
		const liveAccess = `agy-${TOKEN}`;
		const webToken = `web-${TOKEN}`;
		mkdirSync(join(osHome, ".gemini", "antigravity-cli"), { recursive: true });
		writeFileSync(
			join(osHome, ".gemini", "oauth_creds.json"),
			JSON.stringify({ access_token: agyAccess, refresh_token: agyRefresh, account: "owner@example.com" }),
		);
		writeFileSync(
			join(osHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
			JSON.stringify({ access_token: liveAccess, id_token_email: "owner@example.com" }),
		);
		mkdirSync(join(home, "state"), { recursive: true });
		writeFileSync(join(home, "state", "web-local.token"), `${webToken}\n`);

		const indexed = indexRuntimeSecrets(fakeConfig(join(home, "missing-bot")), { HOME: osHome }, logger());

		expect(indexed).toBe(4);
		for (const value of [agyAccess, agyRefresh, liveAccess, webToken])
			expect(redact(`stderr: agy acp start failed: ${value}`)).toContain(REDACTED);
		// Non-secret metadata from the same JSON files is NOT masked.
		expect(redact("account owner@example.com")).toBe("account owner@example.com");
	});

	test("regular files directly under <homeDir>/secrets are indexed; subdirectories, symlinks and a symlinked secrets dir are skipped", () => {
		const osHome = join(home, "os-home");
		mkdirSync(osHome);
		const direct = `direct-${TOKEN}`;
		const nested = `nested-${["Hq8Ld2Wm", "5Zc7Rb3Nx"].join("")}`;
		const linked = `linked-${["Ms4Vk9Ye", "1Gt6Pj0Ua"].join("")}`;
		const elsewhere = `elsewhere-${["Bn3Xf8Kd", "2Wr5Oz7Ci"].join("")}`;
		const outside = join(home, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "target"), `${linked}\n`);
		mkdirSync(join(home, "secrets", "sub"), { recursive: true });
		writeFileSync(join(home, "secrets", "api-key"), `  ${direct}\n`, { mode: 0o600 });
		writeFileSync(join(home, "secrets", "sub", "deep"), nested);
		symlinkSync(join(outside, "target"), join(home, "secrets", "alias"));

		expect(indexRuntimeSecrets(fakeConfig(join(home, "missing-bot")), { HOME: osHome }, logger())).toBe(1);
		expect(redact(`k ${direct}`)).toBe(`k ${REDACTED}`);
		expect(redact(`k ${nested}`)).toBe(`k ${nested}`);
		expect(redact(`k ${linked}`)).toBe(`k ${linked}`);

		// A symlinked secrets directory contributes nothing, even though its target holds a regular file.
		clearSecretIndex();
		rmSync(join(home, "secrets"), { recursive: true });
		mkdirSync(join(outside, "dir"));
		writeFileSync(join(outside, "dir", "file"), elsewhere);
		symlinkSync(join(outside, "dir"), join(home, "secrets"));
		expect(indexRuntimeSecrets(fakeConfig(join(home, "missing-bot")), { HOME: osHome }, logger())).toBe(0);
		expect(redact(`k ${elsewhere}`)).toBe(`k ${elsewhere}`);
	});

	test("PASS/PWD/PASSPHRASE env vars are indexed, lookalikes are not", () => {
		const pass = `db-${TOKEN}`;
		const pwd = `mysql-${TOKEN_REVERSED}`;
		const phrase = ["QqWwEeRrTtYyUuIi", "OoPpAaSsDdFfGgHh"].join("");
		expect(indexEnvSecrets({ DB_PASS: pass, MYSQL_PWD: pwd, SSH_PASSPHRASE: phrase })).toBe(3);
		expect(redact(`v ${pass}`)).toBe(`v ${REDACTED}`);
		expect(redact(`v ${pwd}`)).toBe(`v ${REDACTED}`);
		expect(redact(`v ${phrase}`)).toBe(`v ${REDACTED}`);
		// COMPASS/PASSAGE/BYPASS hold no credential: the bounded suffix must not match them.
		clearSecretIndex();
		expect(indexEnvSecrets({ COMPASS: pass, PASSAGE: pwd, BYPASS: phrase })).toBe(0);
		expect(redact(`v ${pass}`)).toBe(`v ${pass}`);
		expect(redact(`v ${pwd}`)).toBe(`v ${pwd}`);
	});

	test("JSON guard files index pass/pwd/passphrase keys", () => {
		const dbPass = `db-${TOKEN}`;
		const dbPwd = `mysql-${TOKEN_REVERSED}`;
		const phrase = ["QqWwEeRrTtYyUuIi", "OoPpAaSsDdFfGgHh"].join("");
		const guardFile = join(home, "pass.json");
		writeFileSync(
			guardFile,
			JSON.stringify({ db_pass: dbPass, db_pwd: dbPwd, passphrase: phrase, model: "exampleproxy/glm-5.3-flash" }),
		);
		expect(indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile })).toBe(3);
		expect(redact(`v ${dbPass}`)).toBe(`v ${REDACTED}`);
		expect(redact(`v ${dbPwd}`)).toBe(`v ${REDACTED}`);
		expect(redact(`v ${phrase}`)).toBe(`v ${REDACTED}`);
		expect(redact("model exampleproxy/glm-5.3-flash")).toBe("model exampleproxy/glm-5.3-flash");
	});

	test("JSON guard files index connectionString keys", () => {
		// Assembled at runtime so secret scanners do not flag the fixture.
		const conn = `Endpoint=sb://ns.example.com/;SharedAccessKey=${["Zx9Qw3Er", "7Ty1Ui5Op"].join("")}-sentinel`;
		const guardFile = join(home, "conn.json");
		writeFileSync(guardFile, JSON.stringify({ connectionString: conn, connectionTimeout: "30000-ms-sentinel" }));
		expect(indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile })).toBe(1);
		expect(redact(`v ${conn}`)).toBe(`v ${REDACTED}`);
		expect(redact("t 30000-ms-sentinel")).toBe("t 30000-ms-sentinel");
	});

	test("JSON guard files index the credential part of a URL value", () => {
		const token = ["QqWwEeRrTtYyUuIi", "OoPpAaSsDdFfGgHh"].join("");
		const guardFile = join(home, "url.json");
		writeFileSync(guardFile, JSON.stringify({ api_key: `https://example.com/callback?token=${token}` }));
		expect(indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile })).toBe(1);
		expect(redact(`leak ${token}`)).toBe(`leak ${REDACTED}`);
		expect(redact("example.com")).toBe("example.com");
	});

	test("JSON guard files index the userinfo password of a URL value", () => {
		const password = ["QqWwEeRrTtYyUuIi", "OoPpAaSsDdFfGgHh"].join("");
		const guardFile = join(home, "url-userinfo.json");
		writeFileSync(guardFile, JSON.stringify({ api_key: `https://user:${password}@example.com/db` }));
		expect(indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile })).toBe(1);
		expect(redact(`leak ${password}`)).toBe(`leak ${REDACTED}`);
	});

	test("a schemeless user:password@host value under a secret key is not mistaken for an email", () => {
		const authority = `smtp-user:${TOKEN}@mail.example.com`;
		const guardFile = join(home, "authority.json");
		writeFileSync(guardFile, JSON.stringify({ smtp_password: authority, account: "owner@example.com" }));
		expect(indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile })).toBe(1);
		expect(redact(`connect ${authority}`)).toBe(`connect ${REDACTED}`);
		// A plain email stays unmasked: the exemption's intent is addresses, not userinfo without a scheme.
		expect(redact("account owner@example.com")).toBe("account owner@example.com");
	});

	test("a plain URL under a secret key, or under a non-secret key, stays unindexed", () => {
		const guardFile = join(home, "plain-url.json");
		writeFileSync(
			guardFile,
			JSON.stringify({ api_key: "https://example.com/callback", homepage: "https://example.com/" }),
		);
		expect(indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile })).toBe(0);
	});

	test("a UTF-16 guard file is indexed, with and without a BOM", () => {
		const secret = `utf16-${TOKEN}`;
		const cases: Array<{ name: string; bytes: Buffer }> = [
			{
				name: "utf16le-bom.json",
				bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify({ api_key: secret }), "utf16le")]),
			},
			{ name: "utf16le.json", bytes: Buffer.from(JSON.stringify({ api_key: secret }), "utf16le") },
			{
				name: "utf16be-bom.json",
				bytes: Buffer.concat([
					Buffer.from([0xfe, 0xff]),
					Buffer.from(Buffer.from(JSON.stringify({ api_key: secret }), "utf16le")).swap16(),
				]),
			},
		];
		for (const { name, bytes } of cases) {
			const guardFile = join(home, name);
			writeFileSync(guardFile, bytes);
			clearSecretIndex();
			indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile });
			expect(redact(`leak ${secret}`)).toBe(`leak ${REDACTED}`);
		}
	});

	test("a guard file past 256 KiB still indexes a secret at its end", () => {
		const secret = `tail-${TOKEN}`;
		const guardFile = join(home, "big.txt");
		writeFileSync(guardFile, `${"x".repeat(260 * 1024)}${secret}\n`);
		indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile });
		expect(redact(`leak ${secret}`)).toBe(`leak ${REDACTED}`);
	}, 30_000);

	test("a JSON guard file past 256 KiB still indexes a secret at its end", () => {
		const secret = `tail-${TOKEN}`;
		const guardFile = join(home, "big.json");
		writeFileSync(guardFile, JSON.stringify({ padding: "x".repeat(260 * 1024), api_key: secret }));
		expect(indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: guardFile })).toBe(1);
		expect(redact(`leak ${secret}`)).toBe(`leak ${REDACTED}`);
	});

	test("secret-named env vars are indexed but pointer-style names are not read", () => {
		const value = `plain-${TOKEN}`;
		const indexed = indexRuntimeSecrets(
			fakeConfig(join(home, "missing-bot")),
			{ DEPLOY_TOKEN: value, DEPLOY_TOKEN_FILE: "/etc/other-thing", HOME: home },
			logger(),
		);
		// Missing token files degrade to pattern-only for those; the env var was still indexed.
		expect(indexed).toBe(1);
		expect(redact(`v ${value}`)).toBe(`v ${REDACTED}`);
	});

	test("the dashboard path indexes env vars and guard files but never reads the Discord token file", () => {
		const envValue = `plain-${TOKEN}`;
		const guardValue = `guard-${TOKEN_REVERSED}`;
		// Shares no 16-char window with the two values above.
		const tokenValue = ["QqWwEeRrTtYyUuIi", "OoPpAaSsDdFfGgHh"].join("");
		const guardFile = join(home, "guard.json");
		writeFileSync(guardFile, JSON.stringify({ api_key: guardValue }));
		const unreadable = tokenFile("bot", tokenValue);
		chmodSync(unreadable, 0o000);

		const indexed = indexEnvSecrets({
			DEPLOY_TOKEN: envValue,
			DISCORD_BOT_TOKEN_FILE: unreadable,
			JABBU_SECRET_GUARD_FILES: `${guardFile}:${join(home, "missing-guard")}`,
		});

		expect(indexed).toBe(2);
		expect(redact(`env ${envValue}`)).toBe(`env ${REDACTED}`);
		expect(redact(`guard ${guardValue}`)).toBe(`guard ${REDACTED}`);
		chmodSync(unreadable, 0o600);
		expect(redact(`file ${tokenValue}`)).toBe(`file ${tokenValue}`);
	});

	test("JSON guard files: secrets in arrays are indexed, model names are not (r24 safety F2)", () => {
		const apiValue = `api-${TOKEN}`;
		const tokValue = `tok-${TOKEN_REVERSED}`;
		const nestedValue = `nest-${TOKEN}`;
		const topValue = `top-${TOKEN_REVERSED}`;
		const arrayFile = join(home, "array.json");
		writeFileSync(
			arrayFile,
			JSON.stringify({ api_keys: [apiValue, [nestedValue]], tokens: [tokValue], models: ["glm-5.3-flash"] }),
		);
		const topFile = join(home, "top.json");
		writeFileSync(topFile, JSON.stringify([topValue]));

		const indexed = indexEnvSecrets({ JABBU_SECRET_GUARD_FILES: `${arrayFile}:${topFile}` });
		expect(indexed).toBe(4);
		expect(redact(`a ${apiValue}`)).toBe(`a ${REDACTED}`);
		expect(redact(`t ${tokValue}`)).toBe(`t ${REDACTED}`);
		expect(redact(`n ${nestedValue}`)).toBe(`n ${REDACTED}`);
		expect(redact(`p ${topValue}`)).toBe(`p ${REDACTED}`);
		// Non-secret metadata from the same JSON is NOT masked (the over-masking guard).
		expect(redact("model glm-5.3-flash")).toBe("model glm-5.3-flash");
	});
});

describe("indexEnvSecrets: bare _KEY names (r24 safety F3)", () => {
	test("OPENAI_KEY / ANTHROPIC_KEY / GITHUB_KEY are indexed, KEYBOARD / MONKEY / TURKEY are not", () => {
		const openai = `openai-${TOKEN}`;
		const anthropic = `anthropic-${TOKEN_REVERSED}`;
		const github = `github-${TOKEN}`;
		// Shares no 16-char window with any value above, so it masks only if its own name was indexed.
		const keyboard = `keyboard-${["QqWwEeRrTtYyUuIi", "OoPpAaSsDdFfGgHh"].join("")}`;
		const indexed = indexEnvSecrets({
			OPENAI_KEY: openai,
			ANTHROPIC_KEY: anthropic,
			GITHUB_KEY: github,
			KEYBOARD: keyboard,
			MONKEY: keyboard,
			TURKEY: keyboard,
		});
		expect(indexed).toBe(3);
		expect(redact(`o ${openai}`)).toBe(`o ${REDACTED}`);
		expect(redact(`a ${anthropic}`)).toBe(`a ${REDACTED}`);
		expect(redact(`g ${github}`)).toBe(`g ${REDACTED}`);
		expect(redact(`k ${keyboard}`)).toBe(`k ${keyboard}`);
	});
});

describe("indexEnvSecrets: *_URL credential parts (r24 safety F4)", () => {
	test("DATABASE_URL password and webhook path token are indexed, hosts and usernames are not", () => {
		const dbPassword = `dbpw-${TOKEN}`;
		const hookToken = `hook-${TOKEN_REVERSED}`;
		const plainValue = `plain-${["QqWwEeRrTtYyUuIi", "OoPpAaSsDdFfGgHh"].join("")}`;
		const indexed = indexEnvSecrets({
			DATABASE_URL: `postgres://dbuser:${dbPassword}@db.example.com:5432/app`,
			FOO_URL: `https://example.com/hook/${hookToken}`,
			PLAIN_URL: plainValue,
		});
		expect(indexed).toBe(3);
		expect(redact(`pw ${dbPassword}`)).toBe(`pw ${REDACTED}`);
		expect(redact(`hook ${hookToken}`)).toBe(`hook ${REDACTED}`);
		expect(redact(`plain ${plainValue}`)).toBe(`plain ${REDACTED}`);
		expect(redact("host db.example.com")).toBe("host db.example.com");
		expect(redact("host example.com")).toBe("host example.com");
		expect(redact("user dbuser")).toBe("user dbuser");
	});
	test("a percent-encoded URL password is masked in its decoded form too", () => {
		// Assembled at runtime so secret scanners do not flag the fixture.
		const password = ["sentinel p@ss/w0rd", "#QQ9999xx"].join("");
		const indexed = indexEnvSecrets({
			DATABASE_URL: `postgres://dbuser:${encodeURIComponent(password)}@db.example.com/app`,
		});
		expect(indexed).toBeGreaterThanOrEqual(2);
		expect(redact(`encoded ${encodeURIComponent(password)}`)).toBe(`encoded ${REDACTED}`);
		expect(redact(`decoded ${password}`)).toBe(`decoded ${REDACTED}`);
		expect(redact("host db.example.com")).toBe("host db.example.com");
	});
	test("APIKEY, PRIVATEKEY, BEARER, PAT and JWT env names are indexed; PATH and lookalikes are not", () => {
		const value = (name: string): string => `${name.toLowerCase()}-sentinel-${["Zx9Qw3Er", "7Ty1Ui5Op"].join("")}`;
		for (const name of ["OPENAI_APIKEY", "MY_PRIVATEKEY", "AUTH_BEARER", "GITHUB_PAT", "SERVICE_JWT"]) {
			clearSecretIndex();
			expect(indexEnvSecrets({ [name]: value(name) })).toBe(1);
			expect(redact(`x ${value(name)}`)).toBe(`x ${REDACTED}`);
		}
		clearSecretIndex();
		expect(indexEnvSecrets({ PATIENT: value("PATIENT"), COMPAT: value("COMPAT"), SPAT: value("SPAT") })).toBe(0);
	});
	test("*_URI, *_DSN and *_WEBHOOK env values are read as URLs: password and webhook path token are indexed, hosts are not", () => {
		// Assembled at runtime so secret scanners do not flag the fixture.
		const secret = (tag: string): string => `${tag}-sentinel-${["Zx9Qw3Er", "7Ty1Ui5Op"].join("")}`;
		for (const [name, tag] of [
			["DATABASE_URI", "uri"],
			["REDIS_DSN", "dsn"],
		] as const) {
			clearSecretIndex();
			indexEnvSecrets({ [name]: `postgres://dbuser:${secret(tag)}@db.example.com:5432/app` });
			expect(redact(`pw ${secret(tag)}`)).toBe(`pw ${REDACTED}`);
			expect(redact("host db.example.com")).toBe("host db.example.com");
		}
		clearSecretIndex();
		indexEnvSecrets({ SLACK_WEBHOOK: `https://hooks.example.com/services/${secret("hook")}` });
		expect(redact(`hook ${secret("hook")}`)).toBe(`hook ${REDACTED}`);
		expect(redact("host hooks.example.com")).toBe("host hooks.example.com");
	});
	test("*_CONNECTION_STRING env values are indexed whole", () => {
		// Assembled at runtime so secret scanners do not flag the fixture.
		const conn = `Endpoint=sb://ns.example.com/;SharedAccessKey=${["Zx9Qw3Er", "7Ty1Ui5Op"].join("")}-sentinel`;
		for (const name of ["AZURE_STORAGE_CONNECTION_STRING", "SERVICEBUS_CONNECTIONSTRING"]) {
			clearSecretIndex();
			expect(indexEnvSecrets({ [name]: conn })).toBe(1);
			expect(redact(`conn ${conn}`)).toBe(`conn ${REDACTED}`);
		}
	});
});
