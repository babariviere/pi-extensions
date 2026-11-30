import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import toolSubstitute, {
	buildToolSubstituteSection,
	convertGitCommands,
	findGitWrites,
	findJjRoot,
	gitSubcommand,
} from "./index.ts";

const BASE = "/repo";

function writes(command: string, base: string | undefined = BASE) {
	return findGitWrites(command, base).map((w) => `${w.subcommand}@${w.cwd ?? "?"}`);
}

test("gitSubcommand skips global flags", () => {
	assert.equal(gitSubcommand(["git", "log"]), "log");
	assert.equal(gitSubcommand(["git", "--no-pager", "diff"]), "diff");
	assert.equal(gitSubcommand(["git", "-C", "/tmp", "commit"]), "commit");
	assert.equal(gitSubcommand(["git"]), "");
});

test("read-only git is not reported", () => {
	for (const cmd of ["git status", "git log --oneline", "git diff HEAD", "git show abc", "git blame f"]) {
		assert.deepEqual(writes(cmd), [], cmd);
	}
});

test("git writes are reported with the session cwd", () => {
	assert.deepEqual(writes("git commit -m x"), ["commit@/repo"]);
	assert.deepEqual(writes("ls && git rebase -i"), ["rebase@/repo"]);
	assert.deepEqual(writes("GIT_PAGER=cat git reset --hard"), ["reset@/repo"]);
	assert.deepEqual(writes("env git add ."), ["add@/repo"]);
	assert.deepEqual(writes("/usr/bin/git checkout main"), ["checkout@/repo"]);
	assert.deepEqual(writes("sudo -E git clean -fd"), ["clean@/repo"]);
});

test("cd changes the directory a write is judged against", () => {
	assert.deepEqual(writes("cd /other && git commit -m x"), ["commit@/other"]);
	assert.deepEqual(writes("cd sub && git commit -m x"), ["commit@/repo/sub"]);
	assert.deepEqual(writes("cd /a; cd ../b; git commit"), ["commit@/b"]);
});

test("git -C retargets the write", () => {
	assert.deepEqual(writes("git -C /other commit -m x"), ["commit@/other"]);
	assert.deepEqual(writes("git -C sub add ."), ["add@/repo/sub"]);
});

test("unresolvable directories are reported as unknown", () => {
	assert.deepEqual(writes("cd $HOME/x && git commit"), ["commit@?"]);
	assert.deepEqual(writes("cd - && git commit"), ["commit@?"]);
	assert.deepEqual(findGitWrites("git commit", undefined), [{ subcommand: "commit", cwd: undefined }]);
});

test("remote executors are skipped", () => {
	assert.deepEqual(writes("ssh host 'git commit -m x'"), []);
	assert.deepEqual(writes("docker run img git commit"), []);
});

test("nested shell payloads are scanned", () => {
	assert.deepEqual(writes(`bash -c 'git commit -m x'`), ["commit@/repo"]);
	assert.deepEqual(writes(`bash -c 'cd /other && git reset'`), ["reset@/other"]);
	assert.deepEqual(writes(`sh -c "git status"`), []);
});

test("findJjRoot walks up to the .jj directory", () => {
	const base = mkdtempSync(join(tmpdir(), "jjroot-"));
	mkdirSync(join(base, ".jj"));
	const nested = join(base, "a", "b");
	mkdirSync(nested, { recursive: true });
	assert.equal(findJjRoot(nested), base);

	const plain = mkdtempSync(join(tmpdir(), "plain-"));
	assert.equal(findJjRoot(plain), undefined);
});

test("search guidance includes only active direct tools and reachable codemode tools", () => {
	const info = (name: string, exposure: ToolInfo["exposure"]) => ({ name, exposure }) as ToolInfo;
	const section = buildToolSubstituteSection(
		[info("find", "direct"), info("grep", "direct"), info("bash", "direct")],
		["find", "bash"],
	);
	assert.match(section, /find\(\{ pattern: "\*\.test\.ts", path: "extensions" \}\)/);
	assert.doesNotMatch(section, /tools\.|pi\.|`grep`/);
	assert.match(section, /rg --fixed-strings --glob '\*\.ts' 'setModel\('/);
	assert.match(section, /Only when Pi search APIs lack required options or output formatting/);
	assert.match(section, /Version control: inside a jj/);

	const codemode = buildToolSubstituteSection([info("grep", "deferred"), info("codemode", "direct")], ["codemode"]);
	assert.match(codemode, /tools\.grep/);
	assert.doesNotMatch(codemode, /tools\.find|pi\./);
	const activatedDeferred = buildToolSubstituteSection([info("grep", "deferred")], ["grep"]);
	assert.match(activatedDeferred, /grep\(\{/);
	assert.doesNotMatch(activatedDeferred, /tools\.|pi\./);
});

test("does not recommend disabled or unregistered search tools", () => {
	const info = (name: string, exposure: ToolInfo["exposure"]) => ({ name, exposure }) as ToolInfo;
	const section = buildToolSubstituteSection(
		[info("find", "direct"), info("grep", "direct"), info("bash", "direct")],
		["bash"],
	);
	assert.doesNotMatch(section, /tools\.find|tools\.grep|pi\./);
	assert.match(section, /No Pi file-discovery or content-search tool is currently reachable/);
	assert.match(section, /`bash`/);
});

test("before_agent_start writes search guidance to a named mutable prompt section", () => {
	type Hook = (event: { systemPrompt: string; systemPromptOptions: { sections: Record<string, string> } }) => void;
	let hook: Hook | undefined;
	const pi = {
		on(name: string, handler: unknown) {
			if (name === "before_agent_start") hook = handler as Hook;
		},
		getAllTools: () => [{ name: "find", exposure: "direct" }],
		getActiveTools: () => ["find"],
	} as unknown as ExtensionAPI;

	toolSubstitute(pi);
	assert.ok(hook);
	const event = {
		systemPrompt: "base prompt",
		systemPromptOptions: { sections: { preamble: "Base" } as Record<string, string> },
	};
	hook(event);
	assert.equal(event.systemPromptOptions.sections.preamble, "Base");
	assert.match(event.systemPromptOptions.sections.tool_substitute, /`find`/);
	assert.match(event.systemPromptOptions.sections.tool_substitute, /Version control/);
});

test("quoted text and heredocs that write a file are data, not commands", () => {
	assert.deepEqual(writes("sed -i 's#git add a#x#' f"), []);
	assert.deepEqual(writes('echo "git commit -m x"'), []);
	assert.deepEqual(writes("cat > s.sh <<'EOF'\ngit commit -m x\nEOF\ngit status"), []);
	assert.deepEqual(writes("cat > s.sh <<EOF\ngit add .\nEOF\ngit commit"), ["commit@/repo"]);
});

test("a heredoc fed to a shell is checked, in the directory it runs in", () => {
	assert.deepEqual(writes("cd /other && bash <<'EOF'\ngit reset --hard\nEOF"), ["reset@/other"]);
});

test("a subshell keeps its cd to itself", () => {
	assert.deepEqual(writes("(cd /other && git add .) && git commit"), ["add@/other", "commit@/repo"]);
	assert.deepEqual(writes("cd /tmp/x && (cd src && echo a > a && git add a)"), ["add@/tmp/x/src"]);
});

test("git clone, init, fetch and push become jj git only where they run inside a jj repo", () => {
	const jj = (dir: string) => dir.startsWith("/repo");
	assert.equal(convertGitCommands("git clone url", "/repo", jj), "jj git clone url");
	assert.equal(convertGitCommands("ls && jj git fetch", "/repo", jj), "ls && jj git fetch");
	assert.equal(convertGitCommands("bash -c 'git push'", "/repo", jj), "bash -c 'jj git push'");
	assert.equal(convertGitCommands("cd /tmp/x && jj git init -q src", "/repo", jj), "cd /tmp/x && jj git init -q src");
	assert.equal(convertGitCommands("git -C /tmp/x init", "/repo", jj), "git -C /tmp/x init");
	assert.equal(
		convertGitCommands("cat > s.sh <<'EOF'\ngit init\nEOF", "/repo", jj),
		"cat > s.sh <<'EOF'\ngit init\nEOF",
	);
	assert.equal(convertGitCommands("echo 'git push'", "/repo", jj), "echo 'git push'");
	assert.equal(convertGitCommands("/usr/bin/git push", "/repo", jj), "/usr/bin/git push");
});
