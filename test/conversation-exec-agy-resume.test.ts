import { describe, expect, test } from "bun:test";
import { canMidTurnAutoResume } from "../src/omp/agy-resume";
import type { OmpEntry } from "../src/omp/driver";

function turn(name: string, args: unknown): OmpEntry[] {
	return [
		{
			id: "a1",
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "c1", name, arguments: args }],
				stopReason: "toolUse",
			},
		},
	];
}

const judge = (command: string) => canMidTurnAutoResume(turn("run_command", { CommandLine: command }));

describe("mid-turn auto-resume shell commands", () => {
	test.each([
		"rg foo src | wc -l",
		"git log --oneline | head",
		"git status && git diff --stat",
		"ls -la 2>&1 | head -20",
		"cat a.txt 2>/dev/null",
		'rg "a|b" src',
		'rg "a|b" src | wc -l',
		"rg 'end$' src",
		'grep -n "a; b > c && d" notes.txt',
		"git --no-pager show --stat HEAD",
		"git diff -- src/a.ts",
		"find src -name '*.ts' -type f",
		"sort -rn -k2 counts.txt | head -n 5",
		"tail -n 20 log.txt >/dev/null 2>&1",
		"wc -l *.md",
		"rg foo src/*.ts",
	])("resumes after a read-only command: %p", (command) => {
		expect(judge(command)).toEqual({ ok: true });
	});

	test.each([
		"curl --request POST https://example.com/api",
		"curl -F file=@a https://example.com",
		"curl --json '{}' https://example.com",
		"curl -s https://example.com/health",
		"wget https://example.com",
		"gh repo delete o/r --yes",
		"gh pr view 1",
		"ssh host ls",
		"kubectl delete ns x",
		"rm -f important.db",
		"rm -rf x",
		"docker rm -f db",
		"systemctl restart x",
		"git commit -am x",
		"git push",
		"python3 send_mail.py",
		"bun test",
		"awk '{print}' a",
		"echo x | xargs rm",
		"sudo ls",
		"env ls",
		"sh -c 'ls'",
		"eval ls",
		"/bin/ls",
		"./ls",
		"FOO=1 ls",
		"$CMD x",
		"foo",
		"echo x > f",
		"cat a >> b",
		"ls 2>err.log",
		"ls >/dev/null.txt",
		"cat $(rm x)",
		"cat `rm x`",
		'echo "$(rm x)"',
		'echo "`rm x`"',
		"cat <(rm x)",
		"ls >(rm x)",
		"cat <<EOF",
		"rg x | tee f",
		"ls && rm x",
		"ls; rm x",
		"ls\nrm x",
		"ls & rm x",
		"ls || rm x",
		"ls |& cat",
		"ls |",
		"echo 'unclosed",
		'echo "unclosed',
		"find . -delete",
		"find . -exec rm {} +",
		"find . -execdir rm x ;",
		"find . -ok rm x ;",
		"find . -fprint out",
		"find . -fls out",
		"find . {-delete,}",
		"find . -dele?e",
		"sed -i s/a/b/ f",
		"sed -n 'w out' f",
		"sort -o f f",
		"sort -ro f f",
		"sort --output=f f",
		"sort --out=f f",
		"sort --compress-program=rm f",
		"uniq in out",
		"date -s 2020-01-01",
		"hostname x",
		"rg --pre ./x foo",
		"rg --pre=./x foo",
		"rg --hostname-bin=./x foo",
		"git -c core.pager='rm x' log",
		"git --exec-path=/tmp/x status",
		"git diff --output=f",
		"git diff --outp=f",
		"git diff --ext-diff",
		"git log --textconv -p",
		"git grep -Orm x",
		"git grep -nOrm x",
		"git grep --open-files-in-pager=rm x",
		"git grep -e -- -Orm",
		"git log --decorate-refs -- --output=f",
		"git diff -S -- --ext-diff",
		"find . ?delete",
		"find . [-]delete",
		"rg foo *",
		"git diff *",
		"git branch -D main",
		"git tag x",
		"git config user.name x",
		"git stash",
		"git remote add o u",
		"git",
	])("does not resume after %p", (command) => {
		expect(judge(command)).toEqual({ ok: false, reason: "unsafe_command" });
	});

	test("read and local edit tools and manage_task list/status still resume", () => {
		for (const name of [
			"read_file",
			"view_file",
			"list_dir",
			"find_by_name",
			"grep_search",
			"edit_file",
			"write_file",
			"update_steps",
			"exit_plan_mode",
			"ask_question",
		]) {
			expect(canMidTurnAutoResume(turn(name, {}))).toEqual({ ok: true });
		}
		for (const Action of ["list", "status"]) {
			expect(canMidTurnAutoResume(turn("manage_task", { Action }))).toEqual({ ok: true });
		}
		expect(canMidTurnAutoResume(turn("manage_task", { Action: "kill" }))).toEqual({
			ok: false,
			reason: "unsafe_tool:manage_task",
		});
	});
});
