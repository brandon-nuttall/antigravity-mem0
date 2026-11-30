import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { detectNodeBinaries, resolvePluginNodeBin } from "../src/installer.mjs";
import { getPackageVersion, PLUGIN_ROOT } from "../src/mem0-core.mjs";

const CLI_PATH = path.join(PLUGIN_ROOT, "bin", "cli.mjs");

function runCli(args, envOverrides = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CLI_PATH, ...args], {
			cwd: PLUGIN_ROOT,
			env: { ...process.env, ...envOverrides },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

async function startMockServer(handler) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	return {
		url: `http://127.0.0.1:${address.port}`,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

describe("antigravity-mem0 CLI tests", () => {
	let tempRoot;
	const cleanups = [];

	beforeEach(() => {
		tempRoot = mkdtempSync(path.join(tmpdir(), "agymem0-cli-"));
	});

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			await fn().catch(() => {});
		}
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("supports --version and --help", async () => {
		const ver = await runCli(["--version"]);
		assert.equal(ver.code, 0);
		assert.equal(ver.stdout.trim(), getPackageVersion());

		const help = await runCli(["--help"]);
		assert.equal(help.code, 0);
		assert.ok(help.stdout.includes("antigravity-mem0"));
		assert.ok(help.stdout.includes("install"));
		assert.ok(help.stdout.includes("doctor"));
	});

	it("installs server mode non-interactively, checks status/doctor/pause/resume/configure, and uninstalls", async () => {
		let authMode = "ok";
		const mock = await startMockServer((req, res) => {
			res.setHeader("Content-Type", "application/json");
			if (authMode === "reject" || req.headers.authorization !== "Bearer test-cli-secret") {
				res.statusCode = 401;
				res.end(JSON.stringify({ detail: "Unauthorized" }));
				return;
			}
			res.end(JSON.stringify({ status: "ok" }));
		});
		cleanups.push(mock.close);

		const pluginDir = path.join(tempRoot, "installed-plugin");
		const dataDir = path.join(tempRoot, "plugin-data");
		const env = { PLUGIN_DATA: dataDir };

		// 1. Install (server mode)
		const installRes = await runCli(
			[
				"install",
				"--dir",
				pluginDir,
				"--mode",
				"server",
				"--server-url",
				mock.url,
				"--server-auth",
				"bearer",
				"--server-api-key",
				"test-cli-secret",
				"--user-id",
				"alice",
				"--store-secrets",
				"file",
				"--skip-npm-install",
				"--yes",
			],
			env,
		);
		assert.equal(installRes.code, 0, installRes.stderr);

		// Runtime payload exists; dev dirs do not
		assert.equal(existsSync(path.join(pluginDir, "plugin.json")), true);
		assert.equal(existsSync(path.join(pluginDir, "hooks.json")), true);
		assert.equal(existsSync(path.join(pluginDir, "mcp_config.json")), true);
		assert.equal(existsSync(path.join(pluginDir, "bin", "cli.mjs")), true);
		assert.equal(existsSync(path.join(pluginDir, "rules", "AGENTS.md")), true);
		assert.equal(existsSync(path.join(pluginDir, "skills", "search", "SKILL.md")), true);
		assert.equal(existsSync(path.join(pluginDir, "src", "backends", "server-backend.mjs")), true);
		assert.equal(existsSync(path.join(pluginDir, "test")), false);
		assert.equal(existsSync(path.join(pluginDir, "scripts")), false);
		assert.equal(existsSync(path.join(pluginDir, ".github")), false);

		// Config and secrets permissions & contents
		const configFile = path.join(dataDir, "config.json");
		const secretsFile = path.join(dataDir, "secrets.json");

		const readPrivateFile = (filePath) => {
			const fd = openSync(filePath, "r");
			try {
				assert.equal(fstatSync(fd).mode & 0o777, 0o600);
				return readFileSync(fd, "utf8");
			} finally {
				closeSync(fd);
			}
		};

		const savedCfgRaw = readPrivateFile(configFile);
		assert.equal(savedCfgRaw.includes("test-cli-secret"), false);
		const savedCfg = JSON.parse(savedCfgRaw);
		assert.equal(savedCfg.mode, "server");
		assert.equal(savedCfg.userId, "alice");
		assert.equal(savedCfg.serverAuthType, "bearer");

		const savedSecrets = JSON.parse(readPrivateFile(secretsFile));
		assert.equal(savedSecrets.serverApiKey, "test-cli-secret");

		// 2. Status --json (redacted)
		const statusRes = await runCli(["status", "--json"], env);
		assert.equal(statusRes.code, 0);
		assert.equal(statusRes.stdout.includes("test-cli-secret"), false);
		const statusJson = JSON.parse(statusRes.stdout);
		assert.equal(statusJson.mode, "server");
		assert.equal(statusJson.backendHealth.ok, true);
		assert.equal(statusJson.config.secrets.serverApiKeySet, true);

		// 3. Doctor --json (healthy -> exit 0; 401 -> exit 1; unreachable -> exit 1)
		const docOk = await runCli(["doctor", "--dir", pluginDir, "--json"], env);
		assert.equal(docOk.code, 0);
		assert.equal(JSON.parse(docOk.stdout).ok, true);

		authMode = "reject";
		const docAuthFail = await runCli(["doctor", "--dir", pluginDir, "--json"], env);
		assert.equal(docAuthFail.code, 1);
		const docAuthJson = JSON.parse(docAuthFail.stdout);
		assert.equal(docAuthJson.ok, false);
		assert.equal(
			docAuthJson.checks.find((c) => c.id === "backend_health").details.backendStatus,
			"auth_error",
		);
		authMode = "ok";

		// 4. Pause and Resume
		const pauseRes = await runCli(["pause", "--reason", "private task", "--json"], env);
		assert.equal(pauseRes.code, 0);
		assert.equal(JSON.parse(pauseRes.stdout).paused, true);

		const statusPaused = JSON.parse((await runCli(["status", "--json"], env)).stdout);
		assert.equal(statusPaused.paused.paused, true);
		assert.equal(statusPaused.paused.reason, "private task");

		const resumeRes = await runCli(["resume", "--json"], env);
		assert.equal(resumeRes.code, 0);
		assert.equal(JSON.parse(resumeRes.stdout).paused, false);

		// 5. Configure updates config.json without touching pluginDir
		const cfgRes = await runCli(["configure", "--user-id", "bob", "--recall", "false", "--yes", "--json"], env);
		assert.equal(cfgRes.code, 0);
		const updatedCfg = JSON.parse(readPrivateFile(configFile));
		assert.equal(updatedCfg.userId, "bob");
		assert.equal(updatedCfg.recallEnabled, false);

		// 6. Uninstall preserving data, then purging data
		const unPreserve = await runCli(["uninstall", "--dir", pluginDir, "--yes", "--json"], env);
		assert.equal(unPreserve.code, 0);
		assert.equal(existsSync(pluginDir), false);
		assert.equal(existsSync(dataDir), true);

		const unPurge = await runCli(["uninstall", "--dir", pluginDir, "--purge-data", "--yes", "--json"], env);
		assert.equal(unPurge.code, 0);
		assert.equal(existsSync(dataDir), false);

		// Unreachable server check on doctor
		await mock.close();
		const ossDataDir = path.join(tempRoot, "oss-data");
		const ossPluginDir = path.join(tempRoot, "oss-plugin");
		const ossInstall = await runCli(
			[
				"install",
				"--dir",
				ossPluginDir,
				"--mode",
				"oss",
				"--qdrant-url",
				mock.url,
				"--qdrant-collection",
				"team_mem",
				"--qdrant-dimensions",
				"768",
				"--user-id",
				"charlie",
				"--store-secrets",
				"env",
				"--skip-npm-install",
				"--yes",
			],
			{ PLUGIN_DATA: ossDataDir },
		);
		assert.equal(ossInstall.code, 0);
		const ossCfg = JSON.parse(readFileSync(path.join(ossDataDir, "config.json"), "utf8"));
		assert.equal(ossCfg.mode, "oss");
		assert.equal(ossCfg.qdrantDimensions, 768);
		assert.equal(existsSync(path.join(ossDataDir, "secrets.json")), false);

		const ossDocFail = await runCli(["doctor", "--dir", ossPluginDir, "--json"], {
			PLUGIN_DATA: ossDataDir,
		});
		assert.equal(ossDocFail.code, 1);
	});

	it("pins explicit --node-bin in installed manifests only and detects GUI Node ABI", async () => {
		const nodeInfo = detectNodeBinaries();
		assert.equal(nodeInfo.current.path, process.execPath);
		assert.equal(typeof nodeInfo.needsDesktopNodePin, "boolean");

		const pinPluginDir = path.join(tempRoot, "pinned-plugin");
		const pinDataDir = path.join(tempRoot, "pinned-data");
		const res = await runCli(
			[
				"install",
				"--dir",
				pinPluginDir,
				"--mode",
				"server",
				"--server-url",
				"http://127.0.0.1:1",
				"--user-id",
				"alice",
				"--store-secrets",
				"env",
				"--node-bin",
				process.execPath,
				"--skip-npm-install",
				"--yes",
			],
			{ PLUGIN_DATA: pinDataDir },
		);
		assert.equal(res.code, 0, res.stderr);

		assert.equal(resolvePluginNodeBin(pinPluginDir), process.execPath);
		const installedMcp = JSON.parse(readFileSync(path.join(pinPluginDir, "mcp_config.json"), "utf8"));
		assert.equal(installedMcp.mcpServers["antigravity-mem0"].command, process.execPath);

		const installedHooks = JSON.parse(readFileSync(path.join(pinPluginDir, "hooks.json"), "utf8"));
		assert.ok(installedHooks["antigravity-mem0"].PreInvocation[0].command.startsWith(process.execPath));
		assert.ok(installedHooks["antigravity-mem0"].Stop[0].command.startsWith(process.execPath));

		// Source repository manifests must remain portable ("node")
		const repoMcp = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "mcp_config.json"), "utf8"));
		assert.equal(repoMcp.mcpServers["antigravity-mem0"].command, "node");
		const repoHooks = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "hooks.json"), "utf8"));
		assert.ok(repoHooks["antigravity-mem0"].PreInvocation[0].command.startsWith("node "));
	});
});
