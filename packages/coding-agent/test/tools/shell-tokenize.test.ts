import { expect, it } from "bun:test";
import { extractLeadingCdTarget, lexShellCommand, readShellWord } from "@oh-my-pi/pi-coding-agent/tools/shell-tokenize";

it("preserves shell token spelling for reassembly and yields unquoted word values", () => {
	const command = `git -C "my repo" log && echo 'a b' 2>&1`;
	const tokens = lexShellCommand(command);
	expect(tokens.map(token => token.raw).join("")).toBe(command);
	expect(tokens.filter(token => token.kind === "word").map(token => token.value)).toEqual([
		"git",
		"-C",
		"my repo",
		"log",
		"echo",
		"a b",
		"2>",
		"1",
	]);
});

it.each([
	["/some/dir &&", "/some/dir", "&&"],
	["/tmp;", "/tmp", ";"],
	["/tmp&&", "/tmp", "&&"],
	['"/my dir" &&', "/my dir", "&&"],
	["'/a b' &&", "/a b", "&&"],
	[String.raw`/a\ b &&`, "/a b", "&&"],
	["~/proj &&", "~/proj", "&&"],
	["'/tmp/*?[abc]{x,y}' &&", "/tmp/*?[abc]{x,y}", "&&"],
	['"/tmp/*?[abc]{x,y}" &&', "/tmp/*?[abc]{x,y}", "&&"],
	[String.raw`/tmp/\*\?\[abc\]\{x,y\} &&`, "/tmp/*?[abc]{x,y}", "&&"],
	["'$HOME' &&", "$HOME", "&&"],
	[String.raw`\$HOME &&`, "$HOME", "&&"],
	[String.raw`"\$HOME" &&`, "$HOME", "&&"],
] as const)("extracts literal leading cd target from %s", (prefix, path, separator) => {
	expect(extractLeadingCdTarget(`cd ${prefix}echo ok`)).toEqual({ path, rest: "echo ok", separator });
});

it.each([
	"cd /tmp\\\n&& echo",
	'cd "/tmp\\\n" && echo',
	"cd /tmp 2>/dev/null && echo", // #7883: redirects belong to the shell.
	"cd /tmp extra && echo",
	"cd $HOME && ls",
	'cd "$(pwd)" && ls',
	"cd `pwd` && ls",
	"cd /tmp/*/ && pwd",
	"cd /tmp/? && pwd",
	"cd /tmp/[ab] && pwd",
	"cd /tmp/{a,b} && pwd",
	"cd - && pwd",
	"cd +1 && pwd",
	"cd -1 && pwd",
	"cd ~other/proj && pwd",
	"cd /foo || echo fail",
	"cd /tmp &echo",
	"cd /tmp;; echo ok",
	"cd /tmp;& echo ok",
	"cd && echo",
	"cdx /tmp && ls",
])("leaves %s intact for the shell", command => {
	expect(extractLeadingCdTarget(command)).toBeNull();
});

it.each([
	["bun test extra", "bun", "test extra"],
	['"bun test" fix it', "bun test", "fix it"],
	["'bun test' fix it", "bun test", "fix it"],
	[String.raw`"node -e \"process.exit(0)\"" fix it`, 'node -e "process.exit(0)"', "fix it"],
	["'bun test'\nfix the tests", "bun test", "fix the tests"],
	["bun\ntest", "bun", "test"],
	["bun\r\ntest", "bun", "test"],
	[String.raw`'a\"b' rest`, 'a\\"b', "rest"],
])("reads the first shell word of %s", (input, value, rest) => {
	expect(readShellWord(input)).toEqual({ value, rest });
});

it.each(['"bun test', "'bun test"])("reports unfinished quote in %s", input => {
	expect(readShellWord(input)).toBe("unterminated");
});

it("reports no word for whitespace-only input", () => {
	expect(readShellWord("   ")).toBeUndefined();
});

it.each([
	['"" next', "", "next"],
	[`'echo "$HOME"; pwd' next`, 'echo "$HOME"; pwd', "next"],
	[String.raw`"\$HOME" next`, "$HOME", "next"],
	[String.raw`\* next`, "*", "next"],
	['a"b c"d next', "ab cd", "next"],
] as const)("reads only literal shell spelling from %s", (input, value, rest) => {
	expect(readShellWord(input, { literalOnly: true })).toEqual({ value, rest });
});

it.each([
	"$HOST next",
	'"$HOST" next',
	"`pwd` next",
	"$(pwd) next",
	"host* next",
	"host? next",
	"[ab] next",
	"{a,b} next",
	"~ next",
	"~/directory next",
	"~other/directory next",
	"host>file next",
	"host<file next",
	"host|other next",
	"host;other next",
	"host&&other next",
	"(host) next",
	"host\\",
	"host\\\nnext",
	'"host\\\nnext" rest',
])("refuses nonliteral shell input %s without returning unresolved source", input => {
	expect(readShellWord(input, { literalOnly: true })).toBeUndefined();
});

it.each(['"literal', "'literal"])("retains the unterminated quote sentinel for literal-only input %s", input => {
	expect(readShellWord(input, { literalOnly: true })).toBe("unterminated");
});

it.each(["$HOST next", '"$HOST" next'])(
	"keeps unresolved dollar spelling in the existing default mode for %s",
	input => {
		const expected = { value: "$HOST", rest: "next" };
		expect(readShellWord(input)).toEqual(expected);
		expect(readShellWord(input, { literalOnly: false })).toEqual(expected);
	},
);
