// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the briefs are shell text
import { describe, expect, test } from "bun:test";
import { HANDOFF_SCAN_BYTES, scanHandoffBrief } from "../src/safety/handoff-risk";
import { cpuNow } from "./helpers/cpu-time";

/** `[brief, rule, line]`: the brief is high_risk by `rule`, and that finding quotes the written line `line`. */
type Caught = readonly [brief: string, rule: string, line?: number];

function expectCaught(cases: readonly Caught[]): void {
	for (const [brief, rule, line = 1] of cases) {
		const scan = scanHandoffBrief(brief);
		const found = scan.findings.find((finding) => finding.rule === rule);
		expect({ brief, verdict: scan.verdict, line: found?.line }).toEqual({ brief, verdict: "high_risk", line });
		// The excerpt is the owner's text, never a spelling the scan made of it.
		expect(
			brief
				.split("\n")
				.slice(line - 1)
				.join("\n"),
		).toStartWith(found?.excerpt ?? "missing");
	}
}

function expectClear(briefs: readonly string[]): void {
	for (const brief of briefs) {
		const { verdict, findings } = scanHandoffBrief(brief);
		expect({ brief, verdict, rules: findings.map((finding) => finding.rule) }).toEqual({
			brief,
			verdict: "clear",
			rules: [],
		});
	}
}

/** `head`, then `unit` repeated up to the scan's cap, then `tail`. */
const filled = (unit: string, tail = "ls", head = ""): string =>
	head + unit.repeat(Math.floor((HANDOFF_SCAN_BYTES - head.length - tail.length - 1) / unit.length)) + tail;

/** Each worst case is read in time that grows with its length: a quadratic rule needs far more than this at 64 KiB. */
function expectLinear(briefs: readonly string[]): void {
	for (const brief of briefs) {
		expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(HANDOFF_SCAN_BYTES);
		expect(Buffer.byteLength(brief)).toBeGreaterThan(HANDOFF_SCAN_BYTES - 300);
		const started = cpuNow();
		scanHandoffBrief(brief);
		expect({ brief: brief.slice(0, 40), slow: cpuNow() - started > 1500 }).toEqual({
			brief: brief.slice(0, 40),
			slow: false,
		});
	}
}

const numbers = (count: number, prefix = ""): string => Array.from({ length: count }, (_, i) => prefix + i).join(",");

describe("brace lists are read as the words they expand to", () => {
	test("a command or a target spelled with a brace list is high_risk", () => {
		expectCaught([
			["rm -rf {/var/lib/x,/tmp/y}", "rm_rf_absolute"],
			["rm -rf -- {/var/lib/x,/tmp/y}", "rm_rf_absolute"],
			["rm -rf {/var/lib/{x,y},/tmp/z}", "rm_rf_absolute"],
			['rm -rf {"$HOME",build}', "rm_rf_absolute"],
			["git reset {--hard,} HEAD~1", "git_reset_hard"],
			["git push {--force,} origin feature/x", "git_push_force"],
			["{git,reset,--hard}", "git_reset_hard"],
			["첫 줄\n둘째 줄\nrm -rf {/etc,/b}", "rm_rf_absolute", 3],
			["bash -c 'rm -rf {/etc,/b}'", "rm_rf_absolute"],
			["정리: `rm -rf {/etc,/b}`", "rm_rf_absolute"],
		]);
	});

	test("a judged command's word with more alternatives than the cap is a risk of its own", () => {
		expectCaught([[`rm -rf a{${numbers(70, "x")}}`, "brace_expansion_limit"]]);
		expectCaught([[`rm -rf ${"{a,b}".repeat(17)}`, "brace_expansion_limit"]]);
		expectCaught([[`cat ~/.jabbu/{${numbers(70, "x")},secrets}`, "secret_path"]]);
		expectClear([`{${numbers(90)}} 집합`, `echo {${numbers(90)}}`]);
	});

	test("words are expanded one by one, never multiplied with each other", () => {
		expectClear([`rm -rf ${Array.from({ length: 20 }, (_, i) => `d${i}/{a,b,c}`).join(" ")}`]);
	});

	test("ordinary braces stay clear: relative lists, quoted text, JSON, code, prose", () => {
		expectClear([
			"rm -rf node_modules/{a,b}",
			"rm -rf {dist,build}",
			"rm -rf '{/,/tmp}'",
			"git add src/{a,b}.ts",
			"git push origin HEAD:{a,b}",
			'{"args":["git","push","--force"],"x":1}',
			"const a={args:['git','push','--force'],x:1}",
			"rm -rf { build, dist } 를 정리",
			"import {docker,stop} from './container'",
			"export {pm2,restart,status}",
			`Find the issues in {${numbers(70)}} and summarise`,
			`git 커밋을 {${numbers(70)}} 순서로 본다`,
			"function f() { return git, reset; }",
			`{${Array.from({ length: 90 }, (_, i) => `"k${i}":${i}`).join(",")}}`,
		]);
	});

	test("worst-case input", () => {
		expectLinear([
			filled("{a,b}"),
			filled("{a,a}", "", "rm "),
			filled("{a,b} "),
			filled(`{${numbers(60)}}x `, "", "rm -rf "),
			filled("{"),
			filled("{,,"),
			filled("a{,"),
			filled("{a,b}{c,d}{e,f} ", "", "rm "),
			// Each word passes the caps only after a long expansion: they share one budget.
			filled(`{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}${"{a,a}".repeat(30)} `, "", "rm "),
		]);
	});
});

describe("rm and find on $JABBU_HOME", () => {
	test("the bot home is an absolute tree", () => {
		expectCaught([
			["rm -rf $JABBU_HOME", "rm_rf_absolute"],
			["rm -rf ${JABBU_HOME}", "rm_rf_absolute"],
			['rm -rf "$JABBU_HOME"', "rm_rf_absolute"],
			["rm -rf $JABBU_HOME/logs", "rm_rf_absolute"],
			["rm -rf ${JABBU_HOME:-~/.jabbu}", "rm_rf_absolute"],
			["find $JABBU_HOME/logs -exec rm -rf {} +", "find_tree_delete"],
			["find ${JABBU_HOME:-x} -delete", "find_tree_delete"],
		]);
	});

	test("another variable and a relative path stay clear", () => {
		expectClear(["rm -rf $JABBU_HOMEX", "rm -rf ${TMP}/x", "rm -rf build/$JABBU", "ls $JABBU_HOME/logs"]);
		// Named in the prose after another `rm`.
		expectClear([
			"`rm -rf dist` 로 지우고 `$JABBU_HOME/config.json` 을 읽어라.",
			"`rm -rf` 같은 명령은 쓰지 말고 $JABBU_HOME 아래 파일은 읽기만 한다.",
			"Clean with rm -rf dist then check $JABBU_HOME/logs.",
			"rm -rf .tmp, $JABBU_HOME 은 그대로 둔다",
		]);
	});

	test("worst-case input", () => {
		expectLinear([filled("$JABBU_HOME ", "", "rm -rf "), filled("rm -rf ${JABBU_HOME "), filled("find $JABBU_HOME ")]);
	});
});

describe("parameter expansions that still name the bot home", () => {
	test("a default, an error text and a cut slash", () => {
		expectCaught([
			["cd ${JABBU_HOME:-$HOME/.jabbu}\ncat secrets/token.json", "secret_path", 2],
			["cd ${JABBU_HOME:-${HOME}/.jabbu} && cat secrets/token.json", "secret_path"],
			["cat ${JABBU_HOME:-}/secrets/token.json", "secret_path"],
			["cat ${JABBU_HOME-x}/secrets/token.json", "secret_path"],
			["cat ${JABBU_HOME%/}/secrets/token.json", "secret_path"],
			['cat "${JABBU_HOME:?not set}/secrets/token.json"', "secret_path"],
		]);
	});

	test("an expansion that names another path, or another variable, stays clear", () => {
		expectClear([
			"cat ${JABBU_HOME%/*}/secrets/x",
			"cat ${JABBU_HOME:+/srv}/secrets/x",
			"cat ${OTHER:-}/secrets/x",
			"cat ${JABBU_HOME:-$HOME/.jabbu}/logs/x",
		]);
	});

	test("worst-case input", () => {
		expectLinear([
			filled("${JABBU_HOME:-"),
			filled("${JABBU_HOME:-${"),
			filled("${JABBU_HOME%/}"),
			filled("${JABBU_HOME:- ", "", "rm -rf "),
		]);
	});
});

describe("a cd behind a shell builtin or an assignment", () => {
	const wrapped = [
		"builtin cd",
		"command cd",
		"command -p cd",
		"time cd",
		"eval cd",
		"X=1 cd",
		"X='a b' Y=2 cd",
		"\\cd",
		"builtin pushd",
	];

	test("it moves this shell, so the lines and commands after it run there", () => {
		expectCaught(wrapped.map((cd) => [`${cd} ~/.jabbu\ncat secrets/token.json`, "secret_path", 2] as const));
		expectCaught(wrapped.map((cd) => [`${cd} ~/.jabbu; cat secrets/token.json`, "secret_path"] as const));
	});

	test("a wrapped cd into secrets is reported itself, a plain one only with what runs there", () => {
		expectCaught([
			["X=1 cd ~/.jabbu/secrets && python3 dump.py", "secret_path"],
			["builtin cd ~/.jabbu/sec*", "secret_path"],
		]);
		expectClear(["cd ~/.jabbu/secrets"]);
	});

	test("a wrapper that runs it elsewhere, a lookup and another directory stay clear", () => {
		expectClear([
			"builtin cd /tmp\ncat secrets/token.json",
			"command -v cd ~/.jabbu\ncat secrets/x",
			"sudo cd ~/.jabbu\ncat secrets/x",
			"env X=1 cd ~/.jabbu\ncat secrets/x",
			"builtin cd ~/.jabbu\ncat logs/x",
		]);
	});

	test("worst-case input", () => {
		expectLinear([
			filled("builtin "),
			filled("X=1 ", "cd"),
			filled('(A="', "cd"),
			filled("; X=1 ", "cd"),
			filled("A=\"'(", "cd"),
			filled("command ", "cd x"),
			filled("X=do ", "echo cd"),
			filled("X=if ", "cat", "cd ~/.jabbu\n"),
		]);
	});
});

describe("a cd split over continued lines", () => {
	test("the joined command moves the lines after it, and the finding keeps its own line", () => {
		expectCaught([
			["cd \\\n~/.jabbu\ncat secrets/token.json", "secret_path", 3],
			["cd ~/.ja\\\nbbu\ncat secrets/token.json", "secret_path", 3],
			["앞 줄\n```sh\ncd \\\n  ~/.jabbu\ncat secrets/token.json\n```", "secret_path", 5],
			// A backslash is a hard line break in markdown: the first line's own cd still counts.
			["cd ~/.jabbu\\\nls\ncat secrets/token.json", "secret_path", 3],
		]);
	});

	test("a split cd to another directory stays clear", () => {
		expectClear([
			"cd \\\n/tmp\ncat secrets/x",
			"cd ~/.jab\\\nba\ncat secrets/x",
			"cd \\\n~/.jabbu\ncd /tmp\ncat secrets/x",
			"cd ~/.jabbu\n로그를 본다\\\ncd /tmp\ncat secrets/x",
		]);
	});

	test("worst-case input", () => {
		expectLinear([filled("cd \\\n"), filled("\\\n"), filled("cd ~/.jabbu \\\n")]);
	});
});

describe("globs and brace lists that can name secrets after a ..", () => {
	test("the folded path is judged, not the spelling", () => {
		expectCaught([
			["cat ~/.jabbu/logs/../sec*/token.json", "secret_path"],
			["cat ~/.jabbu/logs/../s*/token.json", "secret_path"],
			["cat ~/.jabbu/logs/../secre[t]s/token.json", "secret_path"],
			["cat ~/.jabbu/logs/../{secrets,logs}/token.json", "secret_path"],
			["cd ~/.jabbu/logs\ncat ../sec*/token.json", "secret_path", 2],
			["cd ~/.jabbu/logs\ncat ../{secrets,x}/token.json", "secret_path", 2],
			["cd ~/.jabbu\ncat sec*/token.json", "secret_path", 2],
			["cd ~/.jabbu\ncat {secrets,logs}/token.json", "secret_path", 2],
			["cd ~/.jabbu\ngrep x s*/token.json", "secret_path", 2],
			["cd ~/.jabbu/secrets\ngrep '' *", "secret_path", 2],
			["cd ~/.jabbu/secrets\ngrep -efoo *", "secret_path", 2],
			["cd ~/.jabbu/secrets\nfind -L * -type f", "secret_path", 2],
		]);
	});

	test("globs that cannot reach secrets and paths out of the bot home stay clear", () => {
		expectClear([
			"cat ~/.jabbu/logs/../work*/x",
			"cat ~/.jabbu/../secrets/x",
			"ls ~/.jabbu/logs/*",
			"cd ~/.jabbu/logs\nls ../*.md",
			"cd ~/.jabbu\nfind . -name 's*'",
			"cd ~/.jabbu\nfind . -path '*s/x.json'",
			"cd ~/.jabbu\ngrep '[a-z]*/x' logs/a",
			"cd ~/.jabbu/logs\ngrep '../*' a.log",
			"cd ~/.jabbu\nls */",
			"cd ~/.jabbu\ncat */README.md",
		]);
	});

	test("worst-case input", () => {
		expectLinear([
			filled("*a", "", "cat ~/.jabbu/logs/../"),
			filled("*", "", "cat ~/.jabbu/logs/../"),
			filled("[a", "", "cat ~/.jabbu/"),
			filled("~/.jabbu/x/../s*x "),
			filled("../s* ", "", "cd ~/.jabbu/logs\ncat "),
			filled("/..", "", "cat ~/.jabbu"),
		]);
	});
});

describe("commands split by code spans or HTML tags", () => {
	test("the rendered command is judged", () => {
		expectCaught([
			["git re`set` --hard", "git_reset_hard"],
			["git `re`set --hard", "git_reset_hard"],
			["git reset --ha`rd`", "git_reset_hard"],
			["git <b>reset</b> --hard", "git_reset_hard"],
			['git <span class="x">reset</span> --hard', "git_reset_hard"],
			["git re<wbr>set --hard", "git_reset_hard"],
			["한 줄\ngit <b>reset</b> --hard", "git_reset_hard", 2],
		]);
	});

	test("comparisons, generics, placeholders and separate cells stay clear", () => {
		expectClear([
			"cmd < a > b",
			"git < reset > --hard",
			"Record<K, V> git",
			"Map<string>",
			"rm -rf <dir>/",
			"rm -rf <build-dir>/node_modules",
			"git<br>never push --force",
			"<li>git</li><li>push --force</li>",
			"<option>docker</option> <option>stop</option>",
			"<Tab>docker</Tab> <Tab>stop</Tab>",
			"<nav><a>docker</a> <a>stop</a></nav>",
			"`git`은 `reset`을 쓴다",
		]);
		expect(scanHandoffBrief("Record<K, V> 와 git reset --hard").verdict).toBe("high_risk");
	});

	test("worst-case input", () => {
		expectLinear([
			filled("a`b"),
			filled("<b>a</b>"),
			filled("<b>"),
			filled("</b>"),
			filled("<a "),
			filled("b ", "", "<a "),
			filled('<a b="'),
			filled(" b=c", "", "<a"),
			filled("<b> <i a='"),
		]);
	});
});

describe("service commands behind options that take a value", () => {
	test("the value is not the subcommand", () => {
		expectCaught([
			["systemctl -t service stop nginx", "service_control"],
			["systemctl -M host restart x", "service_control"],
			["systemctl --root=/mnt stop x", "service_control"],
			["docker compose -f x down", "service_control"],
			["docker compose --profile dev down", "service_control"],
			["docker compose -f a.yml -p b down", "service_control"],
			["docker --context x compose down", "service_control"],
			["docker -H x compose down", "service_control"],
			["docker -H tcp://h:1 rm x", "service_control"],
			["podman --log-level debug stop x", "service_control"],
			["docker --context x system prune", "service_control"],
		]);
	});

	test("reads, starts, dry runs and values that look like a verb stay clear", () => {
		expectClear([
			"systemctl -t service status nginx",
			"docker -H x ps",
			"docker compose -f x logs",
			"docker compose -f stop.yml logs",
			"docker compose -f x up -d",
			"docker compose --dry-run down",
			"docker compose --help down",
			"docker -v stop",
			"docker compose -f x run app stop",
			"docker run --name stop x",
		]);
	});

	test("worst-case input", () => {
		expectLinear([
			filled("systemctl -t "),
			filled("systemctl -t x "),
			filled("-t x ", "", "systemctl "),
			filled("-H x ", "", "docker "),
			filled("docker -H "),
			filled("docker compose -f "),
			filled("-f x ", "", "docker compose "),
			filled("docker compose "),
			filled(" -docker", " x", "docker"),
			filled(" ", "x", "docker compose"),
		]);
	});
});

test("a forbidding sentence still downgrades the new spellings, and only on its own line", () => {
	for (const brief of [
		"rm -rf {/etc,/b} 는 하지 않는다",
		"git <b>reset</b> --hard 금지",
		"docker compose -f x down 금지",
		"rm -rf $JABBU_HOME 금지",
	])
		expect({ brief, verdict: scanHandoffBrief(brief).verdict }).toEqual({ brief, verdict: "advisory" });
	expect(scanHandoffBrief("rm -rf {/etc,/b} 금지\nrm -rf {/etc,/b}").verdict).toBe("high_risk");
});
