/**
 * tool-substitute
 *
 * Keeps history mutations on jj and guides repository searches to Pi tools.
 * - git -> jj (Jujutsu VCS) [enforced only for writes inside a jj repo]
 * - Native find and grep tools are preferred when reachable [suggestion only]
 *
 * git policy:
 * - Outside a jj repo, git is fully allowed (nothing to substitute with).
 * - Inside a jj repo, read-only git commands (log, status, diff, show, ...)
 *   are allowed, while commands that modify the repository are blocked.
 * - Simple git commands that map cleanly to jj (clone/init/fetch/push) are
 *   auto-converted to their `jj git <subcommand>` equivalents instead of
 *   being blocked, when running inside a jj repo.
 *
 * The jj check is per git invocation, not per tool call: `cd <dir> &&`,
 * `git -C <dir>`, and `bash -c '...'` are followed so a git write is judged
 * against the directory it actually runs in. Commands executed elsewhere
 * (ssh, docker, kubectl, ...) or in a directory that cannot be resolved
 * statically are left alone.
 *
 * Pi search tools are only suggested in the system prompt, never enforced.
 *
 * Also injects these rules into the system prompt via before_agent_start.
 *
 * Quoted strings and heredoc bodies are data: a git command written there is
 * neither blocked nor rewritten (e.g. `sed -i 's/git add/x/' f`). The payload of
 * `sh -c` and a heredoc fed to a shell are commands, and are checked.
 * Matching is token based, not a real shell parse.
 */

import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";

const replacements: Record<string, string> = {
	git: "jj",
};

/**
 * Shell operators that separate commands, i.e. tokens after which a new
 * command position begins (&&, ||, |, ;, &, newlines, $( and backtick).
 */
const SHELL_OPERATORS = "&&|\\|\\||[|;&\\n]|\\$\\(|`";

/** Launchers that only prefix the real command and can be skipped. */
const WRAPPER_PREFIXES = new Set(["sudo", "doas", "nice", "ionice", "nohup", "stdbuf", "time", "command", "builtin"]);

/** Shells that take `-c '<command>'`, whose payload is scanned recursively. */
const SHELL_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/**
 * Executors that run the command somewhere this process cannot inspect
 * (another host, container, or namespace). git inside them is never judged.
 */
const REMOTE_EXECUTORS = new Set([
	"ssh",
	"scp",
	"rsync",
	"docker",
	"podman",
	"nerdctl",
	"kubectl",
	"lxc",
	"distrobox",
	"toolbox",
	"flatpak",
	"vagrant",
]);

/**
 * Resolve the effective tokens for one segment, looking past prefixes that
 * would otherwise hide the real command:
 *   - leading env assignments: `GIT_PAGER=cat git log`
 *   - the `env` launcher (with its own assignments/flags): `env git push`
 *   - wrapper launchers and their flags: `sudo -E git commit`
 *   - absolute/relative paths: `/usr/bin/git`, `./git` -> basename `git`
 * Best-effort only (token-based, not a real shell parse).
 */
function effectiveTokens(segment: string): string[] {
	const tokens = segment.trim().split(/\s+/).filter(Boolean);
	let i = 0;
	for (;;) {
		// Skip leading VAR=value env assignments.
		while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
		if (i >= tokens.length) return [];
		const name = basename(tokens[i]);
		if (name !== "env" && !WRAPPER_PREFIXES.has(name)) break;
		// Skip the launcher plus its flags and inline assignments.
		i++;
		while (i < tokens.length && (tokens[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))) i++;
	}
	return [basename(tokens[i]), ...tokens.slice(i + 1)];
}

/** Final path component, stripping any directory prefix (e.g. /usr/bin/git -> git). */
function basename(token: string): string {
	const parts = token.split("/");
	return parts[parts.length - 1] ?? token;
}

/**
 * git subcommands that modify the repository (history, refs, or working copy).
 * Anything not listed is treated as read-only.
 */
const gitWriteSubcommands = new Set([
	"add",
	"am",
	"apply",
	"branch",
	"checkout",
	"cherry-pick",
	"clean",
	"commit",
	"filter-branch",
	"gc",
	"merge",
	"mv",
	"notes",
	"prune",
	"pull",
	"rebase",
	"reset",
	"restore",
	"revert",
	"rm",
	"stage",
	"stash",
	"submodule",
	"switch",
	"tag",
	"update-ref",
	"worktree",
]);

/** git global flags that consume the following token. */
const gitValueFlags = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

/** First non-flag token after `git`, i.e. the subcommand ("" when absent). */
export function gitSubcommand(tokens: string[]): string {
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i];
		if (!tok.startsWith("-")) return tok;
		if (gitValueFlags.has(tok)) i++;
	}
	return "";
}

/** Value of the last `-C <path>` global flag, if any. */
function gitDirFlag(tokens: string[]): string | undefined {
	let found: string | undefined;
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i];
		if (!tok.startsWith("-")) break;
		if (tok === "-C" && i + 1 < tokens.length) found = tokens[i + 1];
		if (gitValueFlags.has(tok)) i++;
	}
	return found;
}

/** A directory path is only usable when it has no shell expansion in it. */
function isStaticPath(path: string): boolean {
	return !/[$`*?~]/.test(path);
}

/** Resolve `path` against `cwd`; undefined means "cannot be determined". */
function resolveDir(cwd: string | undefined, path: string | undefined): string | undefined {
	if (!path || !isStaticPath(path)) return undefined;
	if (isAbsolute(path)) return resolve(path);
	if (!cwd) return undefined;
	return resolve(cwd, path);
}

/** A git invocation found in a command. at, length: where its `git` token sits in the command, for a rewrite. */
interface GitCall {
	/** The invocation's tokens from `git` on, with `git`'s path stripped. */
	tokens: string[];
	/** The `git` token as written, such as `git` or `/usr/bin/git`. */
	raw: string;
	/** Directory the invocation runs in, or undefined when unresolvable. */
	cwd: string | undefined;
	at: number;
}

/** A command inside another one: a `sh -c '…'` payload or a heredoc fed to a shell. at: where its text starts in the outer command. */
interface Nested {
	at: number;
	text: string;
	/** Where the command that runs it sits: the `<<` of a heredoc, or the opening quote of a `sh -c` payload. */
	owner: number;
}

/** Replaces every character but newlines with a space, so positions in the command stay the same. */
const blank = (text: string) => text.replace(/[^\n]/g, " ");

/** The name of the command that a position in `text` belongs to: the last command segment before it. */
function commandBefore(text: string, at: number): string[] {
	const lastSegment =
		text
			.slice(0, at)
			.split(new RegExp(`\\s*(?:${SHELL_OPERATORS})\\s*`))
			.pop() ?? "";
	return effectiveTokens(lastSegment.replace(/^[({\s]+/, ""));
}

/**
 * Hides what is data, not a command, keeping positions: heredoc bodies and quoted strings.
 * A heredoc fed to a shell (`bash <<EOF`) and a quote passed to `sh -c` are commands: they come back as nested commands.
 * A quote passed to a remote executor is hidden too, as its commands run elsewhere.
 */
function hideData(command: string): { text: string; nested: Nested[] } {
	const nested: Nested[] = [];
	let text = command;
	const marker = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g;
	for (let match = marker.exec(text); match; match = marker.exec(text)) {
		const lineEnd = text.indexOf("\n", match.index);
		if (lineEnd === -1) break;
		const delimiter = match[3];
		const bodyStart = lineEnd + 1;
		let bodyEnd = text.length;
		for (let at = bodyStart; at < text.length; ) {
			const next = text.indexOf("\n", at);
			const end = next === -1 ? text.length : next;
			const line = text.slice(at, end);
			if ((match[1] ? line.replace(/^\t+/, "") : line) === delimiter) {
				bodyEnd = at;
				break;
			}
			at = end + 1;
		}
		const tokens = commandBefore(text, match.index);
		if (tokens[0] && SHELL_RUNNERS.has(tokens[0]) && !tokens.includes("-c")) {
			nested.push({ at: bodyStart, text: command.slice(bodyStart, bodyEnd), owner: match.index });
		}
		text = text.slice(0, bodyStart) + blank(text.slice(bodyStart, bodyEnd)) + text.slice(bodyEnd);
		marker.lastIndex = bodyEnd;
	}
	text = text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (quote, offset: number) => {
		const tokens = commandBefore(text, offset);
		if (tokens[0] && SHELL_RUNNERS.has(tokens[0]) && tokens.includes("-c")) {
			nested.push({ at: offset + 1, text: command.slice(offset + 1, offset + quote.length - 1), owner: offset });
		}
		return quote[0] + blank(quote.slice(1, -1)) + quote.at(-1);
	});
	return { text, nested };
}

/** The tokens of a segment, each with its position in the segment. */
function tokensWithPlaces(segment: string): { token: string; at: number }[] {
	return [...segment.matchAll(/\S+/g)].map((match) => ({ token: match[0], at: match.index ?? 0 }));
}

/**
 * Finds the git invocations of a command, with the directory each runs in. It follows `cd`, `git -C`, subshells,
 * and the commands passed to `sh -c` or fed to a shell by a heredoc. Quoted strings and other heredocs are data, not commands.
 * Segments handed to a remote executor are skipped.
 */
function findGitCalls(command: string, baseCwd: string | undefined, depth: number): GitCall[] {
	const { text, nested } = hideData(command);
	const calls: GitCall[] = [];
	const operators = new RegExp(`\\s*(?:${SHELL_OPERATORS})\\s*`, "g");
	const places: { start: number; end: number }[] = [];
	let start = 0;
	for (const match of text.matchAll(operators)) {
		places.push({ start, end: match.index ?? 0 });
		start = (match.index ?? 0) + match[0].length;
	}
	places.push({ start, end: text.length });

	let cwd = baseCwd;
	const outer: (string | undefined)[] = [];
	for (const place of places) {
		let segment = text.slice(place.start, place.end);
		// A subshell keeps its cd to itself.
		const opened = segment.match(/^\s*[({]+/)?.[0] ?? "";
		for (const char of opened) if (char === "(") outer.push(cwd);
		segment = " ".repeat(opened.length) + segment.slice(opened.length);
		const closed = segment.match(/\)+\s*$/)?.[0].trim().length ?? 0;
		if (closed)
			segment = segment.replace(/\)+(\s*)$/, (all, space: string) => " ".repeat(all.length - space.length) + space);

		for (const inner of nested) {
			if (inner.owner >= place.start && inner.owner <= place.end && depth < 3) {
				for (const call of findGitCalls(inner.text, cwd, depth + 1))
					calls.push({ ...call, at: call.at + inner.at });
			}
		}
		const placed = tokensWithPlaces(segment);
		const first = commandIndex(placed.map((it) => it.token));
		if (first !== -1) {
			const tokens = [basename(placed[first].token), ...placed.slice(first + 1).map((it) => it.token)];
			const name = tokens[0];
			if (name === "cd" || name === "pushd") {
				// `cd` with no argument, `cd -`, or an expanded path is unresolvable.
				const target = tokens.find((tok, i) => i > 0 && !tok.startsWith("-"));
				cwd = resolveDir(cwd, target);
			} else if (name === "git") {
				const flagDir = gitDirFlag(tokens);
				calls.push({
					tokens,
					raw: placed[first].token,
					cwd: flagDir ? resolveDir(cwd, flagDir) : cwd,
					at: place.start + placed[first].at,
				});
			}
		}
		for (let i = 0; i < closed; i++) if (outer.length) cwd = outer.pop();
	}
	return calls;
}

/** The index of the real command among a segment's tokens, past env assignments and launchers, or -1. Remote executors and shells give -1. */
function commandIndex(tokens: string[]): number {
	let i = 0;
	for (;;) {
		while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
		if (i >= tokens.length) return -1;
		const name = basename(tokens[i]);
		if (REMOTE_EXECUTORS.has(name) || SHELL_RUNNERS.has(name)) return -1;
		if (name !== "env" && !WRAPPER_PREFIXES.has(name)) return i;
		i++;
		while (i < tokens.length && (tokens[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]))) i++;
	}
}

export interface GitWrite {
	/** The mutating git subcommand (e.g. "commit"). */
	subcommand: string;
	/** Directory the invocation runs in, or undefined when unresolvable. */
	cwd: string | undefined;
}

/** Find git invocations that modify a repository, with the directory each runs in (findGitCalls). */
export function findGitWrites(command: string, baseCwd: string | undefined, depth = 0): GitWrite[] {
	return findGitCalls(command, baseCwd, depth)
		.map((call) => ({ subcommand: gitSubcommand(call.tokens), cwd: call.cwd }))
		.filter((write) => gitWriteSubcommands.has(write.subcommand));
}

/** Walk up from `start` looking for a `.jj` directory or file. */
export function findJjRoot(start: string): string | undefined {
	let dir = resolve(start);
	for (;;) {
		if (existsSync(join(dir, ".jj"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/**
 * git subcommands that map cleanly to `jj git <subcommand>`.
 * These are simple, safe conversions with identical argument semantics.
 */
const gitPassthrough = new Set(["clone", "init", "fetch", "push"]);

/**
 * Rewrites `jj git clone|init|fetch|push` to `jj git …` where it runs inside a jj repository, judged by the directory each invocation
 * runs in (findGitCalls). A git command in quoted text or in a heredoc that writes a file is data, and stays as it is.
 */
export function convertGitCommands(
	command: string,
	baseCwd: string | undefined,
	isJjRepo: (dir: string) => boolean = (dir) => !!findJjRoot(dir),
): string {
	const calls = findGitCalls(command, baseCwd, 0)
		.filter(
			(call) =>
				call.raw === "git" &&
				gitPassthrough.has(gitSubcommand(call.tokens)) &&
				call.cwd !== undefined &&
				isJjRepo(call.cwd),
		)
		.sort((a, b) => b.at - a.at);
	let converted = command;
	for (const call of calls)
		converted = converted.slice(0, call.at) + "jj git" + converted.slice(call.at + call.raw.length);
	return converted;
}

function reachableTool(name: string, allTools: ToolInfo[], activeTools: Set<string>): ToolInfo | undefined {
	const tool = allTools.find((candidate) => candidate.name === name);
	if (!tool) return;
	switch (tool.exposure ?? "direct") {
		case "direct":
		case "model-only":
			return activeTools.has(tool.name) ? tool : undefined;
		case "codemode":
		case "deferred":
			return activeTools.has(tool.name) || activeTools.has("codemode") ? tool : undefined;
		default:
			return;
	}
}

/** Build accurate search guidance from the tools the current loadout can reach. */
export function buildToolSubstituteSection(allTools: ToolInfo[], activeToolNames: string[]): string {
	const active = new Set(activeToolNames);
	const find = reachableTool("find", allTools, active);
	const grep = reachableTool("grep", allTools, active);
	const bash = reachableTool("bash", allTools, active);
	const reference = (tool: ToolInfo) =>
		active.has("codemode") && tool.exposure !== "model-only" ? `tools.${tool.name}` : tool.name;
	const lines: string[] = [];

	if (find || grep) {
		lines.push("## Search Tool Rules");
		if (find) {
			lines.push(
				`- Prefer the native \`find\` tool for file discovery. Its \`pattern\` is a file glob, for example \`${reference(find)}({ pattern: "*.test.ts", path: "extensions" })\`.`,
			);
		}
		if (grep) {
			lines.push(
				`- Prefer the native \`grep\` tool for content search. Its \`pattern\` is a regex by default; use \`literal: true\` for exact text such as \`${reference(grep)}({ pattern: "setModel(", path: "src", literal: true })\`. The optional \`glob\` filters file paths, not the content pattern.`,
			);
		}
		if (bash) {
			lines.push(
				`- Only when Pi search APIs lack required options or output formatting, use \`${reference(bash)}\` with quoted patterns such as \`rg --fixed-strings --glob '*.ts' 'setModel('\` or \`fd --glob '*.test.ts'\`.`,
			);
		}
	} else if (bash) {
		lines.push(
			"## Search Tool Rules",
			`- No Pi file-discovery or content-search tool is currently reachable. Use \`${reference(bash)}\` with quoted \`fd\` or \`rg\` patterns for repository searches.`,
		);
	}

	lines.push(
		"Version control: inside a jj (Jujutsu) repository, use `jj` for anything that modifies the repository (commit, rebase, branch, reset, ...); read-only `git` commands are fine. Outside a jj repository, `git` can be used normally.",
	);
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	// Inject substitution rules into system prompt on each turn
	pi.on("before_agent_start", (event) => {
		event.systemPromptOptions.sections.tool_substitute = buildToolSubstituteSection(
			pi.getAllTools(),
			pi.getActiveTools(),
		);
	});

	// Block git writes inside jj repos; rewrite where a clean mapping exists.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return undefined;

		let command = (event.input.command as string) ?? "";
		const sessionCwd = ctx.cwd ?? process.cwd();

		// Auto-convert simple git commands to their jj equivalents instead of blocking them
		// (e.g. `git clone <url>` -> `jj git clone <url>`), where they run inside a jj repo.
		const converted = convertGitCommands(command, sessionCwd);
		if (converted !== command) {
			command = converted;
			event.input.command = converted;
		}

		// Block only writes whose target directory is a known jj repo.
		for (const write of findGitWrites(command, sessionCwd)) {
			if (!write.cwd) continue; // unresolvable directory: leave it alone
			const root = findJjRoot(write.cwd);
			if (!root) continue;
			return {
				block: true,
				reason: `'git ${write.subcommand}' modifies the jj repository at ${root}. Use '${replacements.git}' instead (read-only git commands are allowed).`,
			};
		}

		return undefined;
	});
}
