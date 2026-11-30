import { execFileSync, spawn } from "node:child_process";
import {
	accessSync,
	chmodSync,
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { checkBackendHealth } from "./backends/index.mjs";
import {
	expandHome,
	getBreakerState,
	getDataDir,
	getPackageVersion,
	getPauseState,
	isPaused,
	loadConfig,
	PLUGIN_ROOT,
	readStoredSecrets,
	redactConfig,
	resolveDataDir,
	resolveSecretsWithSources,
	secretsFilePath,
	writeJsonAtomic,
	writeSecrets,
} from "./mem0-core.mjs";

export const ALLOWED_PLUGIN_MANIFEST_KEYS = new Set([
	"name",
	"displayName",
	"description",
	"version",
	"logo",
	"suggestedPrompts",
	"author",
	"homepage",
	"repository",
	"disabled",
]);

const RUNTIME_FILES = [
	"plugin.json",
	"hooks.json",
	"mcp_config.json",
	"package.json",
	"config.example.json",
	"README.md",
	"LICENSE",
	"CHANGELOG.md",
];

const RUNTIME_DIRS = ["assets", "bin", "rules", "skills", "src"];

const SKIP_COPY_PATTERNS = [
	/^node_modules$/,
	/^\.git$/,
	/^config\.json$/,
	/^secrets\.json$/,
	/\.db(-wal|-shm)?$/,
	/\.sqlite(-wal|-shm)?$/,
	/^\.env(\..+)?$/,
	/\.tmp$/,
	/\.tgz$/,
];

export function resolveTargetDir({ scope = "global", dir = "" } = {}) {
	if (dir && String(dir).trim()) {
		return path.resolve(expandHome(String(dir).trim()));
	}
	if (scope === "workspace") {
		return path.resolve(process.cwd(), ".agents", "plugins", "antigravity-mem0");
	}
	return path.join(homedir(), ".gemini", "config", "plugins", "antigravity-mem0");
}

export function detectSiblingCollisions(targetDir) {
	const parentDir = path.dirname(targetDir);
	const targetName = path.basename(targetDir);
	const collisions = [];
	if (!existsSync(parentDir)) return collisions;

	try {
		for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name === targetName) continue;
			const manifestPath = path.join(parentDir, entry.name, "plugin.json");
			if (!existsSync(manifestPath)) continue;
			try {
				const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
				if (parsed?.name === "antigravity-mem0") {
					collisions.push(path.join(parentDir, entry.name));
				}
			} catch {
				// Ignore unreadable sibling manifest.
			}
		}
	} catch {
		// Ignore unreadable parent directory.
	}
	return collisions;
}

function shouldSkipEntry(name) {
	return SKIP_COPY_PATTERNS.some((pattern) => pattern.test(name));
}

function copyDirFiltered(srcDir, destDir) {
	mkdirSync(destDir, { recursive: true, mode: 0o755 });
	for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
		if (shouldSkipEntry(entry.name)) continue;
		const srcPath = path.join(srcDir, entry.name);
		const destPath = path.join(destDir, entry.name);
		if (entry.isDirectory()) {
			copyDirFiltered(srcPath, destPath);
		} else if (entry.isFile()) {
			copyFileSync(srcPath, destPath);
		}
	}
}

export function copyPluginPayload(targetDir, sourceRoot = PLUGIN_ROOT) {
	const resolvedTarget = path.resolve(targetDir);
	const resolvedSource = path.resolve(sourceRoot);
	if (resolvedTarget === resolvedSource) {
		return { copied: false, reason: "target matches source directory", targetDir: resolvedTarget };
	}

	mkdirSync(resolvedTarget, { recursive: true, mode: 0o755 });

	for (const fileName of RUNTIME_FILES) {
		const srcFile = path.join(resolvedSource, fileName);
		if (existsSync(srcFile)) {
			copyFileSync(srcFile, path.join(resolvedTarget, fileName));
		}
	}

	for (const dirName of RUNTIME_DIRS) {
		const srcDir = path.join(resolvedSource, dirName);
		if (existsSync(srcDir)) {
			copyDirFiltered(srcDir, path.join(resolvedTarget, dirName));
		}
	}

	const cliBin = path.join(resolvedTarget, "bin", "cli.mjs");
	if (existsSync(cliBin)) {
		chmodSync(cliBin, 0o755);
	}

	return { copied: true, targetDir: resolvedTarget };
}

function probeNodeBinary(nodePath) {
	try {
		const out = execFileSync(
			nodePath,
			["-e", "console.log(JSON.stringify({version:process.version,modules:process.versions.modules}))"],
			{ encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
		);
		const info = JSON.parse(out.trim());
		return {
			path: nodePath,
			version: info.version,
			modules: String(info.modules),
		};
	} catch {
		return null;
	}
}

function isExecutableFile(filePath) {
	try {
		const st = statSync(filePath);
		if (!st.isFile()) return false;
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function detectNodeBinaries(explicitNodeBin = "") {
	const current = {
		path: process.execPath,
		version: process.version,
		modules: String(process.versions.modules),
	};

	const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
	const seen = new Set();
	const candidates = [];
	const exeName = process.platform === "win32" ? "node.exe" : "node";

	for (const dir of pathEntries) {
		const candidatePath = path.join(dir, exeName);
		if (seen.has(candidatePath) || !isExecutableFile(candidatePath)) continue;
		seen.add(candidatePath);
		const info = probeNodeBinary(candidatePath);
		if (info) candidates.push(info);
	}

	const defaultPath = candidates[0] ?? null;

	const standardSystemPaths =
		process.platform === "win32"
			? []
			: ["/usr/bin/node", "/usr/local/bin/node", "/opt/homebrew/bin/node"];
	for (const sysPath of standardSystemPaths) {
		if (seen.has(sysPath) || !isExecutableFile(sysPath)) continue;
		seen.add(sysPath);
		const info = probeNodeBinary(sysPath);
		if (info) candidates.push(info);
	}

	const systemCandidate =
		candidates.find((c) => standardSystemPaths.includes(c.path)) ?? null;
	const guiDefaultNode = systemCandidate ?? defaultPath;

	let explicit = null;
	if (explicitNodeBin) {
		const resolved = expandHome(explicitNodeBin);
		explicit = probeNodeBinary(resolved);
	}

	const abiMismatch = Boolean(
		(guiDefaultNode && guiDefaultNode.modules !== current.modules) ||
			(defaultPath && defaultPath.modules !== current.modules),
	);
	const isVersionManagerNode = Boolean(
		/([/\\]\.(nvm|fnm|volta|asdf|mise|nodenv)[/\\]|[/\\]nvm[/\\])/i.test(current.path),
	);
	const needsDesktopNodePin = Boolean(
		abiMismatch ||
			(isVersionManagerNode && (!guiDefaultNode || guiDefaultNode.path !== current.path)),
	);

	return {
		current,
		defaultPath,
		systemCandidate,
		guiDefaultNode,
		explicit,
		candidates,
		abiMismatch,
		isVersionManagerNode,
		needsDesktopNodePin,
	};
}

export function resolvePluginNodeBin(pluginDir = PLUGIN_ROOT) {
	const mcpPath = path.join(pluginDir, "mcp_config.json");
	if (existsSync(mcpPath)) {
		try {
			const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
			const cmd = mcp?.mcpServers?.["antigravity-mem0"]?.command;
			if (typeof cmd === "string" && cmd.trim() && cmd.trim() !== "node") {
				return cmd.trim();
			}
		} catch {
			// Fall back to current process.execPath if mcp_config.json cannot be parsed.
		}
	}
	return process.execPath;
}

function quoteShellToken(token) {
	if (!/[\s"'\\]/.test(token)) return token;
	return `"${token.replace(/(["\\])/g, "\\$1")}"`;
}

export function pinNodeCommandInInstalledManifests(targetDir, nodeBin) {
	const resolvedTarget = path.resolve(targetDir);
	if (resolvedTarget === path.resolve(PLUGIN_ROOT)) {
		throw new Error("Refusing to rewrite source repository manifests");
	}
	const hooksPath = path.join(resolvedTarget, "hooks.json");
	if (existsSync(hooksPath)) {
		const hooks = JSON.parse(readFileSync(hooksPath, "utf8"));
		for (const group of Object.values(hooks)) {
			if (!group || typeof group !== "object") continue;
			for (const list of Object.values(group)) {
				if (!Array.isArray(list)) continue;
				for (const entry of list) {
					if (typeof entry?.command === "string") {
						entry.command = entry.command.replace(/^(?:"[^"]+"|\S+)/, quoteShellToken(nodeBin));
					}
				}
			}
		}
		writeJsonAtomic(hooksPath, hooks);
		chmodSync(hooksPath, 0o644);
	}

	const mcpPath = path.join(resolvedTarget, "mcp_config.json");
	if (existsSync(mcpPath)) {
		const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
		if (mcp?.mcpServers?.["antigravity-mem0"]) {
			mcp.mcpServers["antigravity-mem0"].command = nodeBin;
		}
		writeJsonAtomic(mcpPath, mcp);
		chmodSync(mcpPath, 0o644);
	}
}

export function checkBetterSqliteAbi(pluginDir = PLUGIN_ROOT, nodeBin = process.execPath) {
	const moduleDir = path.join(pluginDir, "node_modules", "better-sqlite3");
	if (!existsSync(moduleDir)) {
		return {
			status: "warn",
			message:
				"better-sqlite3 is not installed in plugin directory yet (run npm install --omit=dev inside plugin dir before using oss mode)",
		};
	}

	try {
		execFileSync(
			nodeBin,
			[
				"--input-type=module",
				"-e",
				"import('better-sqlite3').then((m)=>{const Db=m.default;const db=new Db(':memory:');db.close();}).catch((e)=>{console.error(e.message);process.exit(1);})",
			],
			{ cwd: pluginDir, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] },
		);
		const probed = probeNodeBinary(nodeBin);
		return {
			status: "pass",
			message: `better-sqlite3 loads cleanly under ${nodeBin} (${probed?.version ?? process.version})`,
		};
	} catch (error) {
		const detail = error?.stderr?.trim() || error?.message || "native module load failed";
		return {
			status: "fail",
			message: `better-sqlite3 failed to load under ${nodeBin}: ${detail}. Run "npm rebuild better-sqlite3" inside ${pluginDir} with that Node binary.`,
		};
	}
}

function runCommandAsync(command, args, options) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d.toString("utf8");
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) {
				resolve({ stdout, stderr });
				return;
			}
			const err = new Error(`${command} ${args.join(" ")} failed with exit code ${code}: ${stderr.trim() || stdout.trim()}`);
			err.stderr = stderr;
			err.stdout = stdout;
			err.status = code;
			reject(err);
		});
	});
}

export async function installDependencies(targetDir, targetNodeBin = process.execPath, mode = "oss") {
	const binDir = path.dirname(targetNodeBin);
	const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
	const siblingNpm = path.join(binDir, npmBin);
	const npmExec = isExecutableFile(siblingNpm) ? siblingNpm : npmBin;
	const env = {
		...process.env,
		PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
	};

	await runCommandAsync(npmExec, ["install", "--omit=dev", "--no-audit", "--no-fund"], {
		cwd: targetDir,
		env,
	});

	if (mode !== "oss") {
		return { ok: true, rebuilt: false };
	}

	const firstCheck = checkBetterSqliteAbi(targetDir, targetNodeBin);
	if (firstCheck.status === "pass") {
		return { ok: true, rebuilt: false };
	}

	try {
		await runCommandAsync(npmExec, ["rebuild", "better-sqlite3"], {
			cwd: targetDir,
			env,
		});
	} catch (error) {
		return {
			ok: false,
			rebuilt: true,
			error: error?.stderr?.trim() || error?.message || firstCheck.message,
		};
	}

	const secondCheck = checkBetterSqliteAbi(targetDir, targetNodeBin);
	return {
		ok: secondCheck.status === "pass",
		rebuilt: true,
		error: secondCheck.status === "pass" ? undefined : secondCheck.message,
	};
}

export function readExistingDataConfig(dataDir = resolveDataDir()) {
	const file = path.join(dataDir, "config.json");
	if (!existsSync(file)) return null;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

export function buildPersistableConfig(mergedConfig) {
	const allowedKeys = [
		"mode",
		"userId",
		"agentId",
		"metadataSource",
		"metadataChannel",
		"qdrantUrl",
		"qdrantCollection",
		"qdrantDimensions",
		"llmBaseUrl",
		"embedModel",
		"extractModel",
		"serverUrl",
		"serverAuthType",
		"serverTimeoutMs",
		"fallbackSecretsFile",
		"recallEnabled",
		"recallTopK",
		"recallThreshold",
		"recallTimeoutMs",
		"recallMaxChars",
		"captureEnabled",
		"captureMaxChars",
		"captureMinChars",
		"telemetry",
	];
	const clean = {};
	for (const key of allowedKeys) {
		if (mergedConfig[key] !== undefined) {
			clean[key] = mergedConfig[key];
		}
	}
	return clean;
}

export function writeInstalledConfigAndSecrets({ config, secrets = null, storeSecrets = "env" }) {
	const dataDir = getDataDir();
	const configPath = path.join(dataDir, "config.json");
	writeJsonAtomic(configPath, buildPersistableConfig(config));

	let secretsPath = null;
	if (storeSecrets === "file" && secrets) {
		secretsPath = writeSecrets(secrets, dataDir);
	}
	return { dataDir, configPath, secretsPath };
}

function checkManifestIntegrity(pluginDir) {
	const manifestPath = path.join(pluginDir, "plugin.json");
	if (!existsSync(manifestPath)) {
		return { status: "fail", message: `Missing plugin.json in ${pluginDir}` };
	}

	let manifest;
	try {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		return { status: "fail", message: `Invalid plugin.json: ${error?.message ?? error}` };
	}

	const extraKeys = Object.keys(manifest).filter((k) => !ALLOWED_PLUGIN_MANIFEST_KEYS.has(k));
	if (extraKeys.length > 0) {
		return {
			status: "fail",
			message: `plugin.json contains disallowed top-level keys: ${extraKeys.join(", ")}`,
		};
	}

	const hooksPath = path.join(pluginDir, "hooks.json");
	if (!existsSync(hooksPath)) {
		return { status: "fail", message: `Missing hooks.json at plugin root (${pluginDir})` };
	}
	try {
		JSON.parse(readFileSync(hooksPath, "utf8"));
	} catch (error) {
		return { status: "fail", message: `Invalid hooks.json: ${error?.message ?? error}` };
	}

	const mcpPath = path.join(pluginDir, "mcp_config.json");
	if (!existsSync(mcpPath)) {
		return { status: "fail", message: `Missing mcp_config.json in ${pluginDir}` };
	}
	try {
		JSON.parse(readFileSync(mcpPath, "utf8"));
	} catch (error) {
		return { status: "fail", message: `Invalid mcp_config.json: ${error?.message ?? error}` };
	}

	const rulePath = path.join(pluginDir, "rules", "AGENTS.md");
	if (!existsSync(rulePath)) {
		return { status: "fail", message: `Missing rules/AGENTS.md in ${pluginDir}` };
	}
	const ruleContent = readFileSync(rulePath, "utf8");
	if (/^---\r?\n/.test(ruleContent)) {
		return { status: "fail", message: "rules/AGENTS.md must not contain YAML frontmatter" };
	}

	return {
		status: "pass",
		message: `Manifest valid (${manifest.name}@${manifest.version})`,
	};
}

export async function runDoctor({ pluginDir = PLUGIN_ROOT, checkAbi = true } = {}) {
	const checks = [];
	const majorNode = Number(process.versions.node.split(".")[0]);
	checks.push({
		id: "node_version",
		status: majorNode >= 20 ? "pass" : "fail",
		message:
			majorNode >= 20
				? `Node.js ${process.version} (ABI ${process.versions.modules})`
				: `Node.js >= 20 required (found ${process.version})`,
	});

	checks.push({
		id: "plugin_manifest",
		...checkManifestIntegrity(pluginDir),
	});

	const config = loadConfig();
	let configStatus = "pass";
	let configMessage = `Mode "${config.mode}", userId "${config.userId}"`;
	if (!config.userId || !String(config.userId).trim()) {
		configStatus = "fail";
		configMessage = "userId is empty";
	} else if (config.mode === "oss") {
		if (!config.qdrantUrl || !config.qdrantCollection || !(Number(config.qdrantDimensions) > 0)) {
			configStatus = "fail";
			configMessage = "Invalid oss mode config (qdrantUrl, qdrantCollection, qdrantDimensions required)";
		} else {
			configMessage = `Mode "oss", userId "${config.userId}", collection "${config.qdrantCollection}" (${config.qdrantDimensions} dims)`;
		}
	} else if (config.mode === "server") {
		try {
			const parsed = new URL(config.serverUrl);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				throw new Error("protocol must be http or https");
			}
			configMessage = `Mode "server", userId "${config.userId}", auth "${config.serverAuthType}"`;
		} catch (error) {
			configStatus = "fail";
			configMessage = `Invalid serverUrl "${config.serverUrl}": ${error?.message ?? error}`;
		}
	}
	checks.push({ id: "config", status: configStatus, message: configMessage });

	const resolved = resolveSecretsWithSources(config);
	const secPath = secretsFilePath();
	let secPermWarn = "";
	if (existsSync(secPath)) {
		try {
			const modeBits = statSync(secPath).mode & 0o777;
			if ((modeBits & 0o077) !== 0) {
				secPermWarn = ` (warning: ${secPath} permissions are 0${modeBits.toString(8)}, expected 0600)`;
			}
		} catch {
			// ignore stat errors
		}
	}

	if (config.mode === "oss") {
		if (resolved.secrets.llmApiKey) {
			checks.push({
				id: "secrets",
				status: secPermWarn ? "warn" : "pass",
				message: `LLM key present via ${resolved.sources.llmApiKey}; Qdrant key ${
					resolved.secrets.qdrantApiKey ? `set via ${resolved.sources.qdrantApiKey}` : "not set (optional)"
				}${secPermWarn}`,
			});
		} else {
			checks.push({
				id: "secrets",
				status: "fail",
				message: `Missing LLM API key (checked env, ${secPath}, fallbackSecretsFile)${secPermWarn}`,
			});
		}
	} else if (config.serverAuthType === "none") {
		checks.push({
			id: "secrets",
			status: secPermWarn ? "warn" : "pass",
			message: `No server key required for serverAuthType="none"${secPermWarn}`,
		});
	} else if (resolved.secrets.serverApiKey) {
		checks.push({
			id: "secrets",
			status: secPermWarn ? "warn" : "pass",
			message: `Server API key present via ${resolved.sources.serverApiKey} (${config.serverAuthType})${secPermWarn}`,
		});
	} else {
		checks.push({
			id: "secrets",
			status: "fail",
			message: `Missing server API key for serverAuthType="${config.serverAuthType}" (checked MEM0_SERVER_API_KEY and ${secPath})${secPermWarn}`,
		});
	}

	const health = await checkBackendHealth(config, resolved.secrets);
	checks.push({
		id: "backend_health",
		status: health.ok ? "pass" : "fail",
		message: health.message,
		details: { backendStatus: health.status, ...(health.details ?? {}) },
	});

	if (config.mode === "oss" && checkAbi) {
		const abi = checkBetterSqliteAbi(pluginDir, resolvePluginNodeBin(pluginDir));
		checks.push({ id: "sqlite_abi", ...abi });
	} else {
		checks.push({
			id: "sqlite_abi",
			status: "pass",
			message:
				config.mode === "server"
					? "Skipped in server mode (zero native better-sqlite3 dependency)"
					: "Skipped ABI check",
		});
	}

	const pauseState = getPauseState();
	checks.push({
		id: "pause_state",
		status: pauseState.paused ? "warn" : "pass",
		message: pauseState.paused
			? `Automatic recall/capture paused${pauseState.reason ? ` (${pauseState.reason})` : ""}`
			: "Automatic recall/capture active",
	});

	const breaker = getBreakerState();
	checks.push({
		id: "circuit_breaker",
		status: breaker.open || breaker.failures > 0 ? "warn" : "pass",
		message: breaker.open
			? `Circuit breaker open (${Math.ceil(breaker.remainingMs / 60_000)}m remaining): ${breaker.lastError}`
			: breaker.failures > 0
				? `Circuit breaker closed with ${breaker.failures} recent failure(s)`
				: "Circuit breaker closed (0 failures)",
	});

	const summary = {
		pass: checks.filter((c) => c.status === "pass").length,
		warn: checks.filter((c) => c.status === "warn").length,
		fail: checks.filter((c) => c.status === "fail").length,
	};

	return {
		ok: summary.fail === 0,
		version: getPackageVersion(),
		mode: config.mode,
		pluginDir,
		dataDir: resolveDataDir(),
		checks,
		summary,
	};
}

export async function runStatus() {
	const config = loadConfig();
	const resolved = resolveSecretsWithSources(config);
	const paused = getPauseState();
	const breaker = getBreakerState();
	const backendHealth = await checkBackendHealth(config, resolved.secrets);

	return {
		version: getPackageVersion(),
		mode: config.mode,
		pluginRoot: PLUGIN_ROOT,
		dataDir: resolveDataDir(),
		paused,
		breaker,
		recallEnabled: config.recallEnabled,
		captureEnabled: config.captureEnabled,
		config: redactConfig(config, resolved),
		backendHealth,
	};
}

function assertSafeRemovableDir(dirPath) {
	const resolved = path.resolve(dirPath);
	const forbidden = new Set(["/", homedir(), tmpdir()]);
	if (!resolved || forbidden.has(resolved) || resolved.length < 5) {
		throw new Error(`Refusing to remove unsafe directory path: "${resolved}"`);
	}
	return resolved;
}

export async function runUninstall({
	targetDir,
	purgeData = false,
	yes = false,
	interactive = false,
	confirmFn = null,
} = {}) {
	const resolvedTarget = assertSafeRemovableDir(targetDir);
	let removedPluginDir = false;
	if (existsSync(resolvedTarget)) {
		rmSync(resolvedTarget, { recursive: true, force: true });
		removedPluginDir = true;
	}

	const dataDir = resolveDataDir();
	let removedDataDir = false;
	if (existsSync(dataDir)) {
		let shouldPurge = Boolean(purgeData);
		if (!shouldPurge && interactive && confirmFn && !yes) {
			shouldPurge = await confirmFn(`Also remove local plugin data (${dataDir})?`, false);
		}
		if (shouldPurge) {
			const safeDataDir = assertSafeRemovableDir(dataDir);
			rmSync(safeDataDir, { recursive: true, force: true });
			removedDataDir = true;
		}
	}

	return {
		removedPluginDir,
		removedDataDir,
		pluginDir: resolvedTarget,
		dataDir,
	};
}

export { isPaused, readStoredSecrets };
