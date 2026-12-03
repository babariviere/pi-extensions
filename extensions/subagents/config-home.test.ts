import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareConfigHome } from "./config-home.ts";

test("prepareConfigHome copies the dirs that get written to and links the rest", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-config-home-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = join(dir, "config");
	mkdirSync(join(source, "jj"), { recursive: true });
	mkdirSync(join(source, "gh"), { recursive: true });
	writeFileSync(join(source, "jj", "config.toml"), "[user]\nname = 'dev'\n");
	writeFileSync(join(source, "gh", "hosts.yml"), "github.com:\n");

	const destination = join(dir, "sandbox.agents", "xdg");
	const prepared = await prepareConfigHome(destination, { source, cwd: dir });

	assert.equal(prepared.path, destination);
	assert.deepEqual(prepared.problems, []);
	// jj is a real copy: it is the directory jj writes its per-repo record into,
	// and writing through a link would land outside the run's writable roots.
	assert.equal(lstatSync(join(destination, "jj")).isSymbolicLink(), false);
	assert.match(readFileSync(join(destination, "jj", "config.toml"), "utf-8"), /name = 'dev'/);
	assert.equal(
		readFileSync(join(destination, "jj", "conf.d", "zz-pi-sandbox.toml"), "utf-8"),
		'[signing]\nbehavior = "drop"\n',
	);
	// Everything else keeps working, without becoming writable.
	assert.equal(lstatSync(join(destination, "gh")).isSymbolicLink(), true);
	assert.match(readFileSync(join(destination, "gh", "hosts.yml"), "utf-8"), /github.com/);

	// The copy is independent of the real config home.
	writeFileSync(join(destination, "jj", "config.toml"), "changed");
	assert.match(readFileSync(join(source, "jj", "config.toml"), "utf-8"), /name = 'dev'/);
});

test("only records for the selected jj workspace are copied", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-config-records-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = join(dir, "source");
	const destination = join(dir, "private");
	const repo = join(dir, "shared");
	const dot = join(dir, "checkout", ".jj");
	const cwd = join(dir, "checkout", "subdir");
	const repoId = "0123456789abcdef0123";
	const workspaceId = "fedcba9876543210fedc";
	for (const path of [repo, dot, cwd]) mkdirSync(path, { recursive: true });
	writeFileSync(join(dot, "repo"), "../../shared");
	writeFileSync(join(repo, "config-id"), repoId);
	writeFileSync(join(dot, "workspace-config-id"), workspaceId);
	for (const group of ["repos", "workspaces"]) {
		for (const id of [repoId, workspaceId]) {
			const path = join(source, "jj", group, id);
			mkdirSync(path, { recursive: true });
			writeFileSync(join(path, "config.toml"), id);
		}
	}
	assert.deepEqual(await prepareConfigHome(destination, { source, cwd }), { path: destination, problems: [] });
	for (const [group, active, unrelated] of [
		["repos", repoId, workspaceId],
		["workspaces", workspaceId, repoId],
	]) {
		assert.equal(readFileSync(join(destination, "jj", group, active, "config.toml"), "utf8"), active);
		assert.equal(existsSync(join(destination, "jj", group, unrelated)), false);
	}
});

test("prepareConfigHome does nothing when the tool it exists for is unconfigured", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-config-home-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const source = join(dir, "empty-config");
	mkdirSync(source, { recursive: true });
	const prepared = await prepareConfigHome(join(dir, "xdg"), { source });
	assert.equal(prepared.path, undefined);
	assert.deepEqual(prepared.problems, []);
	assert.equal(existsSync(join(dir, "xdg")), false);
});
