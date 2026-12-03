import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// jj writes workspace records to its config home. Give the worker a private
// copy of jj's config without copying unrelated configuration directories.
const SANDBOX_JJ_CONFIG = '[signing]\nbehavior = "drop"\n';

export interface PreparedConfigHome {
	/** The new config home, or undefined when there was nothing to prepare. */
	path?: string;
	/** Why it is not usable, if it is not. */
	problems: string[];
}

// jj keeps separate config IDs for the shared repository and the current workspace.
// In a secondary workspace .jj/repo is a path to the shared repository.
async function copyActiveRecords(source: string, destination: string, cwd: string) {
	let root = resolve(cwd);
	while (!existsSync(join(root, ".jj"))) {
		if (root === dirname(root)) return;
		root = dirname(root);
	}
	const dot = join(root, ".jj");
	let repo = join(dot, "repo");
	if (existsSync(repo) && !existsSync(join(repo, "config-id"))) {
		if ((await stat(repo)).isFile()) repo = resolve(dot, (await readFile(repo, "utf8")).trim());
	}
	for (const [group, file] of [
		["repos", join(repo, "config-id")],
		["workspaces", join(dot, "workspace-config-id")],
	] as const) {
		if (!existsSync(file)) continue;
		const id = (await readFile(file, "utf8")).trim();
		if (!/^[0-9a-f]{20}$/.test(id)) continue;
		const record = join(source, group, id);
		if (existsSync(record)) await cp(record, join(destination, group, id), { recursive: true, dereference: true });
	}
}

/**
 * Build `destination` as a config home mirroring `source` (the real
 * `XDG_CONFIG_HOME`, or `~/.config`). Never throws: a run without it is the
 * previous behaviour, a run with it can commit.
 */
export async function prepareConfigHome(
	destination: string,
	opts: { source?: string; cwd?: string } = {},
): Promise<PreparedConfigHome> {
	const source = opts.source ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
	// Nothing to work around when the tool that needs it is not configured here.
	if (!existsSync(join(source, "jj"))) return { problems: [] };

	const problems: string[] = [];
	try {
		await mkdir(destination, { recursive: true });
		for (const entry of await readdir(source)) {
			const to = join(destination, entry);
			if (existsSync(to)) continue;
			try {
				if (entry === "jj") {
					const from = join(source, entry);
					await cp(from, to, {
						recursive: true,
						dereference: true,
						filter: (path) => path !== join(from, "repos") && path !== join(from, "workspaces"),
					});
					await copyActiveRecords(from, to, opts.cwd ?? process.cwd());
				} else await symlink(join(source, entry), to);
			} catch (error) {
				problems.push(`config home: ${entry}: ${String(error).split("\n")[0]}`);
			}
		}
		const jjDir = join(destination, "jj");
		if (existsSync(jjDir)) {
			const overrides = join(jjDir, "conf.d");
			await mkdir(overrides, { recursive: true });
			await writeFile(join(overrides, "zz-pi-sandbox.toml"), SANDBOX_JJ_CONFIG, { mode: 0o600 });
		}
	} catch (error) {
		return { problems: [`config home: ${String(error).split("\n")[0]}`] };
	}
	return { path: destination, problems };
}
