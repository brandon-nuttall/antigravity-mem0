#!/usr/bin/env node
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkServerHealth, listQdrantCollections, probeQdrantCollection } from "../src/backends/index.mjs";
import {
	isInteractive,
	promptConfirm,
	promptSecret,
	promptSelect,
	promptText,
} from "../src/cli-prompts.mjs";
import {
	copyPluginPayload,
	detectNodeBinaries,
	detectSiblingCollisions,
	installDependencies,
	pinNodeCommandInInstalledManifests,
	readExistingDataConfig,
	readStoredSecrets,
	resolveTargetDir,
	runDoctor,
	runStatus,
	runUninstall,
	writeInstalledConfigAndSecrets,
} from "../src/installer.mjs";
import {
	getPackageVersion,
	loadConfig,
	redactConfig,
	resolveDataDir,
	setPaused,
} from "../src/mem0-core.mjs";

const VERSION = getPackageVersion();

function printHelp() {
	process.stdout.write(`antigravity-mem0 v${VERSION}
Self-hosted / OSS Mem0 memory plugin & installer for Google Antigravity

Usage:
  antigravity-mem0 <command> [options]

Commands:
  install       Install plugin files and configure an existing Mem0 backend
  configure     Update config.json / secrets.json in $PLUGIN_DATA without reinstalling files
  doctor        Verify Node ABI, manifests, config, secrets, and live backend health
  status        Show redacted active config, pause/breaker state, and backend health
  pause         Pause automatic PreInvocation recall and Stop capture hooks
  resume        Resume automatic PreInvocation recall and Stop capture hooks
  uninstall     Remove installed plugin directory (and optionally $PLUGIN_DATA)

Options:
  --scope <global|workspace>    Install target scope (default: global)
  --dir <path>                  Explicit plugin install/target directory
  --mode <oss|server>           Backend mode (oss = Qdrant + OpenAI-compat, server = Mem0 REST)
  --qdrant-url <url>            Qdrant REST URL (default: http://localhost:6333)
  --qdrant-collection <name>    Qdrant collection name (default: antigravity_memory)
  --qdrant-dimensions <int>     Qdrant vector dimensions (must match collection/embedder)
  --qdrant-api-key <key>        Qdrant API key (optional)
  --llm-base-url <url>          OpenAI-compatible LLM & embedder base URL
  --llm-api-key <key>           LLM / embedder API key (use placeholder like "ollama" for local)
  --embed-model <id>            Embedding model ID
  --extract-model <id>          Fact extraction model ID
  --server-url <url>            Self-hosted Mem0 REST server URL (default: http://localhost:8000)
  --server-auth <type>          Server auth: none | api-key | bearer (default: none)
  --server-api-key <key>        Server API key / bearer token
  --user-id <id>                Memory user_id scope (default: OS username)
  --agent-id <id>               Optional agent_id isolation (empty shares dedup pool)
  --store-secrets <file|env>    Store secrets in $PLUGIN_DATA/secrets.json (0600) or env vars only
  --recall <true|false>         Enable automatic PreInvocation recall (default: true)
  --capture <true|false>        Enable automatic Stop capture (default: true)
  --node-bin <path>             Explicit Node binary to pin in installed hooks.json / mcp_config.json
  --skip-npm-install            Skip running npm install --omit=dev in target directory
  --reason <text>               Optional reason recorded when pausing hooks
  --purge-data                  With uninstall: also remove $PLUGIN_DATA directory
  --json                        Output machine-readable JSON (status, doctor, pause, resume, etc.)
  -y, --yes                     Accept defaults and overwrite/proceed without interactive prompts
  --non-interactive             Alias for non-interactive flag mode
  -h, --help                    Show this help text
  -v, --version                 Show package version
`);
}

function parseBoolOption(raw, flagName) {
	if (raw === undefined) return undefined;
	const norm = String(raw).trim().toLowerCase();
	if (norm === "true" || norm === "1" || norm === "yes") return true;
	if (norm === "false" || norm === "0" || norm === "no") return false;
	throw new Error(`Invalid boolean value for --${flagName}: "${raw}" (expected true or false)`);
}

function parsePositiveIntOption(raw, flagName) {
	if (raw === undefined) return undefined;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`Invalid positive integer for --${flagName}: "${raw}"`);
	}
	return parsed;
}

function validateHttpUrl(raw) {
	try {
		const parsed = new URL(String(raw).trim());
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return "URL must start with http:// or https://";
		}
		return true;
	} catch {
		return "Enter a valid URL (for example http://localhost:6333)";
	}
}

function printDoctorReport(report) {
	const icon = { pass: "PASS", warn: "WARN", fail: "FAIL" };
	process.stdout.write(`\nantigravity-mem0 doctor (mode: ${report.mode})\n`);
	process.stdout.write(`  Plugin dir: ${report.pluginDir}\n`);
	process.stdout.write(`  Data dir:   ${report.dataDir}\n\n`);
	for (const check of report.checks) {
		process.stdout.write(`  [${icon[check.status] ?? check.status}] ${check.id}: ${check.message}\n`);
	}
	process.stdout.write(
		`\nSummary: ${report.summary.pass} passed, ${report.summary.warn} warnings, ${report.summary.fail} failed\n`,
	);
}

function printStatusReport(status) {
	process.stdout.write(`antigravity-mem0 v${status.version} (${status.mode} mode)\n`);
	process.stdout.write(`  Data dir:       ${status.dataDir}\n`);
	process.stdout.write(`  User ID:        ${status.config.userId}\n`);
	process.stdout.write(`  Agent ID:       ${status.config.agentId || "(shared pool)"}\n`);
	process.stdout.write(
		`  Hooks:          recall=${status.recallEnabled}, capture=${status.captureEnabled}, paused=${status.paused.paused}${
			status.paused.reason ? ` (${status.paused.reason})` : ""
		}\n`,
	);
	process.stdout.write(
		`  Circuit breaker:${status.breaker.open ? ` OPEN (${status.breaker.failures} failures)` : ` closed (${status.breaker.failures} failures)`}\n`,
	);
	if (status.mode === "oss") {
		process.stdout.write(`  Qdrant:         ${status.config.qdrantUrl} / ${status.config.qdrantCollection} (${status.config.qdrantDimensions} dims)\n`);
		process.stdout.write(`  LLM endpoint:   ${status.config.llmBaseUrl} (embed=${status.config.embedModel}, extract=${status.config.extractModel})\n`);
	} else {
		process.stdout.write(`  Mem0 server:    ${status.config.serverUrl} (auth=${status.config.serverAuthType})\n`);
	}
	process.stdout.write(
		`  Backend health: ${status.backendHealth.ok ? "OK" : status.backendHealth.status.toUpperCase()} — ${status.backendHealth.message}\n`,
	);
}

function buildConfigAndSecretsFromFlags(values, baseConfig, existingSecrets) {
	const config = { ...baseConfig };
	if (values.mode !== undefined) {
		const mode = values.mode.trim().toLowerCase();
		if (mode !== "oss" && mode !== "server") {
			throw new Error(`Invalid --mode "${values.mode}" (expected "oss" or "server")`);
		}
		config.mode = mode;
	}
	if (values["user-id"] !== undefined) config.userId = values["user-id"].trim();
	if (values["agent-id"] !== undefined) config.agentId = values["agent-id"].trim();
	if (values["qdrant-url"] !== undefined) config.qdrantUrl = values["qdrant-url"].trim();
	if (values["qdrant-collection"] !== undefined) config.qdrantCollection = values["qdrant-collection"].trim();
	if (values["qdrant-dimensions"] !== undefined) {
		config.qdrantDimensions = parsePositiveIntOption(values["qdrant-dimensions"], "qdrant-dimensions");
	}
	if (values["llm-base-url"] !== undefined) config.llmBaseUrl = values["llm-base-url"].trim();
	if (values["embed-model"] !== undefined) config.embedModel = values["embed-model"].trim();
	if (values["extract-model"] !== undefined) config.extractModel = values["extract-model"].trim();
	if (values["server-url"] !== undefined) config.serverUrl = values["server-url"].trim();
	if (values["server-auth"] !== undefined) {
		const auth = values["server-auth"].trim().toLowerCase();
		if (auth !== "none" && auth !== "api-key" && auth !== "bearer") {
			throw new Error(`Invalid --server-auth "${values["server-auth"]}" (expected none, api-key, or bearer)`);
		}
		config.serverAuthType = auth;
	}

	const recallFlag = parseBoolOption(values.recall, "recall");
	if (recallFlag !== undefined) config.recallEnabled = recallFlag;
	const captureFlag = parseBoolOption(values.capture, "capture");
	if (captureFlag !== undefined) config.captureEnabled = captureFlag;

	let storeSecrets = "env";
	if (values["store-secrets"] !== undefined) {
		const norm = values["store-secrets"].trim().toLowerCase();
		if (norm !== "file" && norm !== "env") {
			throw new Error(`Invalid --store-secrets "${values["store-secrets"]}" (expected file or env)`);
		}
		storeSecrets = norm;
	} else if (
		values["qdrant-api-key"] !== undefined ||
		values["llm-api-key"] !== undefined ||
		values["server-api-key"] !== undefined ||
		existingSecrets.qdrantApiKey ||
		existingSecrets.llmApiKey ||
		existingSecrets.serverApiKey
	) {
		storeSecrets = "file";
	}

	const secrets = {
		qdrantApiKey: values["qdrant-api-key"] ?? existingSecrets.qdrantApiKey ?? "",
		llmApiKey: values["llm-api-key"] ?? existingSecrets.llmApiKey ?? "",
		serverApiKey: values["server-api-key"] ?? existingSecrets.serverApiKey ?? "",
	};

	return { config, secrets, storeSecrets };
}

async function runInteractiveConfiguration(values, baseConfig, existingSecrets) {
	const config = { ...baseConfig };
	const secrets = { ...existingSecrets };

	const mode = values.mode
		? values.mode.trim().toLowerCase()
		: await promptSelect(
				"\nHow do you want to connect to your existing Mem0 backend?",
				[
					{
						label: "oss",
						value: "oss",
						hint: "Direct mem0ai/oss -> existing Qdrant + OpenAI-compatible LLM & embedder",
					},
					{
						label: "server",
						value: "server",
						hint: "Self-hosted Mem0 HTTP REST server (zero native SQLite dependency)",
					},
				],
				config.mode === "server" ? 1 : 0,
			);
	config.mode = mode === "server" ? "server" : "oss";

	let storeSecrets = values["store-secrets"] ? values["store-secrets"].trim().toLowerCase() : "file";

	if (config.mode === "oss") {
		let qdrantReady = false;
		while (!qdrantReady) {
			config.qdrantUrl = values["qdrant-url"]
				? values["qdrant-url"].trim()
				: await promptText("Qdrant URL", {
						defaultValue: config.qdrantUrl,
						validate: validateHttpUrl,
					});

			secrets.qdrantApiKey =
				values["qdrant-api-key"] !== undefined
					? values["qdrant-api-key"]
					: await promptSecret("Qdrant API key (optional; leave blank if unauthenticated)", {
							allowEmpty: true,
							existingValue: secrets.qdrantApiKey,
						});

			process.stdout.write(`  Probing Qdrant at ${config.qdrantUrl}...\n`);
			const listed = await listQdrantCollections(config.qdrantUrl, secrets.qdrantApiKey, 2500);
			if (listed.authError) {
				process.stdout.write(`  Warning: ${listed.error}.\n`);
				const retry = await promptConfirm("Re-enter Qdrant URL / API key?", true);
				if (retry && !values["qdrant-url"] && values["qdrant-api-key"] === undefined) {
					continue;
				}
				qdrantReady = true;
			} else if (!listed.reachable) {
				process.stdout.write(`  Warning: Qdrant unreachable (${listed.error}).\n`);
				const choice = await promptSelect(
					"Continue anyway or re-enter Qdrant connection?",
					[
						{ label: "Continue offline with these settings", value: "continue" },
						{ label: "Re-enter Qdrant URL / API key", value: "retry" },
					],
					0,
				);
				if (choice === "retry" && !values["qdrant-url"]) continue;
				qdrantReady = true;
			} else {
				if (listed.collections.length > 0 && !values["qdrant-collection"]) {
					const opts = [
						...listed.collections.map((c) => ({ label: c, value: c })),
						{ label: "Enter a new or custom collection name", value: "__custom__" },
					];
					const defaultIdx = Math.max(0, listed.collections.indexOf(config.qdrantCollection));
					const picked = await promptSelect(
						`Found ${listed.collections.length} Qdrant collection(s):`,
						opts,
						defaultIdx,
					);
					config.qdrantCollection =
						picked === "__custom__"
							? await promptText("Qdrant collection name", {
									defaultValue: config.qdrantCollection,
									validate: (v) => (v.trim() ? true : "Collection name cannot be empty"),
								})
							: picked;
				} else if (values["qdrant-collection"]) {
					config.qdrantCollection = values["qdrant-collection"].trim();
				} else {
					config.qdrantCollection = await promptText("Qdrant collection name", {
						defaultValue: config.qdrantCollection,
						validate: (v) => (v.trim() ? true : "Collection name cannot be empty"),
					});
				}
				qdrantReady = true;
			}
		}

		const probe = await probeQdrantCollection(
			config.qdrantUrl,
			config.qdrantCollection,
			secrets.qdrantApiKey,
			2500,
		);
		if (probe.exists && probe.storedDimensions != null) {
			process.stdout.write(
				`  Detected existing collection "${config.qdrantCollection}": ${probe.storedDimensions}-dim vectors (${probe.pointsCount ?? 0} points).\n`,
			);
			config.qdrantDimensions = values["qdrant-dimensions"]
				? parsePositiveIntOption(values["qdrant-dimensions"], "qdrant-dimensions")
				: Number(
						await promptText("Qdrant vector dimensions", {
							defaultValue: String(probe.storedDimensions),
							validate: (v) => {
								const n = Number(v);
								if (!Number.isInteger(n) || n <= 0) return "Enter a positive integer";
								if (n !== probe.storedDimensions) {
									return `Collection stores ${probe.storedDimensions}-dim vectors; refusing mismatched dimension`;
								}
								return true;
							},
						}),
					);
			if (config.qdrantDimensions !== probe.storedDimensions) {
				throw new Error(
					`Collection "${config.qdrantCollection}" stores ${probe.storedDimensions}-dim vectors, which conflicts with --qdrant-dimensions ${config.qdrantDimensions}`,
				);
			}
		} else {
			config.qdrantDimensions = values["qdrant-dimensions"]
				? parsePositiveIntOption(values["qdrant-dimensions"], "qdrant-dimensions")
				: Number(
						await promptText("Qdrant vector dimensions (must match embedder)", {
							defaultValue: String(config.qdrantDimensions),
							validate: (v) =>
								Number.isInteger(Number(v)) && Number(v) > 0 ? true : "Enter a positive integer",
						}),
					);
		}

		config.llmBaseUrl = values["llm-base-url"]
			? values["llm-base-url"].trim()
			: await promptText(
					"OpenAI-compatible LLM & embedder base URL (e.g. OpenAI, LiteLLM, Ollama /v1)",
					{
						defaultValue: config.llmBaseUrl,
						validate: validateHttpUrl,
					},
				);

		secrets.llmApiKey =
			values["llm-api-key"] !== undefined
				? values["llm-api-key"]
				: await promptSecret("LLM / embedder API key", {
						allowEmpty: true,
						hint: 'For local gateways like Ollama, enter a placeholder such as "ollama", or leave blank if using MEM0_LLM_API_KEY / OPENAI_API_KEY env var.',
						existingValue: secrets.llmApiKey,
					});

		config.embedModel = values["embed-model"]
			? values["embed-model"].trim()
			: await promptText("Embedding model ID", { defaultValue: config.embedModel });

		config.extractModel = values["extract-model"]
			? values["extract-model"].trim()
			: await promptText("Extraction / dedup LLM model ID", { defaultValue: config.extractModel });

		if (!values["store-secrets"]) {
			storeSecrets = await promptSelect(
				"Where should API keys be stored?",
				[
					{
						label: "$PLUGIN_DATA/secrets.json (chmod 0600)",
						value: "file",
						hint: "Recommended for Desktop IDE / GUI launches",
					},
					{
						label: "Environment variables only",
						value: "env",
						hint: "MEM0_LLM_API_KEY / OPENAI_API_KEY / MEM0_QDRANT_API_KEY",
					},
				],
				0,
			);
		}
	} else {
		let serverReady = false;
		while (!serverReady) {
			config.serverUrl = values["server-url"]
				? values["server-url"].trim()
				: await promptText("Mem0 REST server base URL", {
						defaultValue: config.serverUrl,
						validate: validateHttpUrl,
					});

			config.serverAuthType = values["server-auth"]
				? values["server-auth"].trim().toLowerCase()
				: await promptSelect(
						"Server authentication mode:",
						[
							{ label: "none", value: "none", hint: "No auth header (AUTH_DISABLED)" },
							{ label: "api-key", value: "api-key", hint: "X-API-Key header" },
							{ label: "bearer", value: "bearer", hint: "Authorization: Bearer <token>" },
						],
						config.serverAuthType === "api-key" ? 1 : config.serverAuthType === "bearer" ? 2 : 0,
					);

			if (config.serverAuthType !== "none") {
				secrets.serverApiKey =
					values["server-api-key"] !== undefined
						? values["server-api-key"]
						: await promptSecret("Mem0 server API key / bearer token", {
								allowEmpty: true,
								existingValue: secrets.serverApiKey,
							});
			}

			process.stdout.write(`  Probing Mem0 server at ${config.serverUrl}...\n`);
			const probe = await checkServerHealth(config, secrets);
			if (probe.ok) {
				process.stdout.write(`  Success: ${probe.message} (${probe.endpoint}).\n`);
				serverReady = true;
			} else if (probe.status === "auth_error") {
				process.stdout.write(`  Auth rejected: ${probe.message}.\n`);
				const retry = await promptConfirm("Re-enter server auth / credentials?", true);
				if (!retry) serverReady = true;
			} else {
				process.stdout.write(`  Warning: ${probe.message}.\n`);
				const choice = await promptSelect(
					"Continue anyway or retry server settings?",
					[
						{ label: "Continue offline with these settings", value: "continue" },
						{ label: "Re-enter server URL / auth", value: "retry" },
					],
					0,
				);
				if (choice === "continue") serverReady = true;
			}
		}

		if (config.serverAuthType !== "none" && !values["store-secrets"]) {
			storeSecrets = await promptSelect(
				"Where should the server API key be stored?",
				[
					{
						label: "$PLUGIN_DATA/secrets.json (chmod 0600)",
						value: "file",
						hint: "Recommended for Desktop IDE / GUI launches",
					},
					{
						label: "Environment variable only (MEM0_SERVER_API_KEY)",
						value: "env",
					},
				],
				0,
			);
		} else if (config.serverAuthType === "none" && !values["store-secrets"]) {
			storeSecrets = "env";
		}
	}

	config.userId = values["user-id"]
		? values["user-id"].trim()
		: await promptText("Memory userId", {
				defaultValue: config.userId,
				validate: (v) => (v.trim() ? true : "userId cannot be empty"),
			});

	if (values["agent-id"] !== undefined) {
		config.agentId = values["agent-id"].trim();
	} else {
		process.stdout.write(
			"  Leave agentId empty to share one deduplication pool across all agents; set a value only to isolate Antigravity.\n",
		);
		config.agentId = await promptText("Optional agentId", { defaultValue: config.agentId || "" });
	}

	const recallFlag = parseBoolOption(values.recall, "recall");
	config.recallEnabled =
		recallFlag !== undefined
			? recallFlag
			: await promptConfirm("Enable automatic per-turn recall (PreInvocation)?", config.recallEnabled);

	const captureFlag = parseBoolOption(values.capture, "capture");
	config.captureEnabled =
		captureFlag !== undefined
			? captureFlag
			: await promptConfirm("Enable automatic background turn capture (Stop)?", config.captureEnabled);

	return { config, secrets, storeSecrets };
}

function printRedactedSummary({ targetDir, dataDir, config, secrets, storeSecrets }) {
	const redacted = redactConfig(config, secrets);
	process.stdout.write("\nConfiguration summary (secrets redacted):\n");
	if (targetDir) process.stdout.write(`  Plugin dir:    ${targetDir}\n`);
	process.stdout.write(`  Data dir:      ${dataDir}\n`);
	process.stdout.write(`  Mode:          ${redacted.mode}\n`);
	process.stdout.write(`  User / Agent:  ${redacted.userId} / ${redacted.agentId || "(shared pool)"}\n`);
	if (redacted.mode === "oss") {
		process.stdout.write(
			`  Qdrant:        ${redacted.qdrantUrl} / ${redacted.qdrantCollection} (${redacted.qdrantDimensions} dims, key=${redacted.secrets.qdrantApiKeySet ? "set" : "none"})\n`,
		);
		process.stdout.write(
			`  LLM / Embed:   ${redacted.llmBaseUrl} (${redacted.extractModel} / ${redacted.embedModel}, key=${redacted.secrets.llmApiKeySet ? "set" : "unset"})\n`,
		);
	} else {
		process.stdout.write(
			`  Server:        ${redacted.serverUrl} (auth=${redacted.serverAuthType}, key=${redacted.secrets.serverApiKeySet ? "set" : "none"})\n`,
		);
	}
	process.stdout.write(`  Secret store:  ${storeSecrets === "file" ? `${dataDir}/secrets.json (0600)` : "env vars only"}\n`);
	process.stdout.write(`  Hooks:         recall=${redacted.recallEnabled}, capture=${redacted.captureEnabled}\n\n`);
}

async function handleInstall(values) {
	const interactive = isInteractive(values);
	let scope = values.scope ? values.scope.trim().toLowerCase() : "global";
	if (scope !== "global" && scope !== "workspace") {
		throw new Error(`Invalid --scope "${values.scope}" (expected global or workspace)`);
	}
	let explicitDir = values.dir || "";

	if (interactive && !values.dir && !values.scope) {
		scope = await promptSelect(
			"Where should antigravity-mem0 be installed?",
			[
				{ label: "Global (~/.gemini/config/plugins/antigravity-mem0)", value: "global" },
				{ label: "Workspace (./.agents/plugins/antigravity-mem0)", value: "workspace" },
			],
			0,
		);
	}

	const targetDir = resolveTargetDir({ scope, dir: explicitDir });
	const collisions = detectSiblingCollisions(targetDir);
	if (collisions.length > 0) {
		process.stdout.write(
			`Warning: another directory already declares "antigravity-mem0": ${collisions.join(", ")}\n`,
		);
	}

	const existingDir = existsSync(targetDir);
	if (existingDir && interactive) {
		const proceed = await promptConfirm(
			`Target directory ${targetDir} already exists. Upgrade plugin files (existing $PLUGIN_DATA config/secrets will be preserved unless reconfigured)?`,
			true,
		);
		if (!proceed) {
			process.stdout.write("Aborted.\n");
			return 0;
		}
	}

	const baseConfig = loadConfig();
	const existingDataConfig = readExistingDataConfig();
	const existingSecrets = readStoredSecrets();
	const dataDir = resolveDataDir();

	let finalConfig = baseConfig;
	let finalSecrets = existingSecrets;
	let storeSecrets = "env";
	let writeConfig = true;

	if (interactive) {
		let shouldConfigure = true;
		if (existingDataConfig) {
			shouldConfigure = await promptConfirm(
				`Existing configuration found in ${dataDir}/config.json. Reconfigure settings?`,
				false,
			);
		}
		if (shouldConfigure) {
			const result = await runInteractiveConfiguration(values, baseConfig, existingSecrets);
			finalConfig = result.config;
			finalSecrets = result.secrets;
			storeSecrets = result.storeSecrets;
		} else {
			writeConfig = false;
		}
	} else {
		const result = buildConfigAndSecretsFromFlags(values, baseConfig, existingSecrets);
		finalConfig = result.config;
		finalSecrets = result.secrets;
		storeSecrets = result.storeSecrets;
	}

	if (interactive) {
		printRedactedSummary({
			targetDir,
			dataDir,
			config: finalConfig,
			secrets: finalSecrets,
			storeSecrets,
		});
		const confirmed = await promptConfirm("Proceed with installation?", true);
		if (!confirmed) {
			process.stdout.write("Aborted.\n");
			return 0;
		}
	}

	const nodeInfo = detectNodeBinaries(values["node-bin"] || "");
	if (values["node-bin"] && !nodeInfo.explicit) {
		throw new Error(`--node-bin "${values["node-bin"]}" is not a valid executable Node.js binary`);
	}

	let targetNodeBin = nodeInfo.explicit ? nodeInfo.explicit.path : nodeInfo.current.path;
	let shouldPinNode = Boolean(values["node-bin"]);

	if (!values["node-bin"] && nodeInfo.needsDesktopNodePin) {
		const guiNode = nodeInfo.guiDefaultNode;
		const guiMajor = guiNode ? Number(guiNode.version.replace(/^v/, "").split(".")[0]) : 0;
		const canUseSystemNode = Boolean(guiNode && guiMajor >= 20 && guiNode.path !== nodeInfo.current.path);

		if (interactive) {
			const guiDesc = guiNode
				? `${guiNode.path} (${guiNode.version}, ABI ${guiNode.modules})`
				: "none on standard system PATH (/usr/bin/node)";
			process.stdout.write(
				`\nNotice: Antigravity Desktop GUI runs with a minimal system PATH (system Node: ${guiDesc}), while your shell is running ${nodeInfo.current.path} (${nodeInfo.current.version}, ABI ${nodeInfo.current.modules}).\n`,
			);
			const options = [
				{
					label: `Pin ${nodeInfo.current.path} (${nodeInfo.current.version}) in installed manifests`,
					value: "pin-current",
					hint: "Recommended for Desktop GUI / nvm / fnm",
				},
			];
			if (canUseSystemNode) {
				options.push({
					label: `Use system ${guiNode.path} (${guiNode.version})`,
					value: "use-system",
					hint: "Installs dependencies under system Node for portable manifests",
				});
			}
			const choice = await promptSelect(
				"Which Node binary should installed hooks and MCP server use?",
				options,
				0,
			);
			if (choice === "use-system" && canUseSystemNode) {
				targetNodeBin = guiNode.path;
				shouldPinNode = false;
			} else {
				targetNodeBin = nodeInfo.current.path;
				shouldPinNode = true;
			}
		} else {
			targetNodeBin = nodeInfo.current.path;
			shouldPinNode = true;
		}
	}

	const copyResult = copyPluginPayload(targetDir);
	if (shouldPinNode && copyResult.copied) {
		pinNodeCommandInInstalledManifests(targetDir, targetNodeBin);
	}

	if (writeConfig) {
		writeInstalledConfigAndSecrets({
			config: finalConfig,
			secrets: finalSecrets,
			storeSecrets,
		});
	}

	let depResult = { ok: true, skipped: true };
	if (!values["skip-npm-install"]) {
		if (!values.json) {
			process.stdout.write(`Installing production dependencies in ${targetDir}...\n`);
		}
		depResult = await installDependencies(targetDir, targetNodeBin, finalConfig.mode);
		if (!depResult.ok) {
			throw new Error(`Dependency/ABI verification failed: ${depResult.error}`);
		}
	}

	const doctorReport = await runDoctor({
		pluginDir: targetDir,
		checkAbi: !values["skip-npm-install"],
	});

	if (values.json) {
		process.stdout.write(
			`${JSON.stringify(
				{
					installed: true,
					pluginDir: targetDir,
					dataDir,
					copied: copyResult.copied,
					pinnedNodeBin: shouldPinNode ? targetNodeBin : null,
					dependencies: depResult,
					doctor: doctorReport,
				},
				null,
				2,
			)}\n`,
		);
		return 0;
	}

	printDoctorReport(doctorReport);
	process.stdout.write(`\nInstalled antigravity-mem0 to ${targetDir}\n`);
	if (storeSecrets === "env") {
		if (finalConfig.mode === "oss") {
			process.stdout.write(
				"Ensure MEM0_LLM_API_KEY (or OPENAI_API_KEY) is exported in Antigravity's environment.\n",
			);
		} else if (finalConfig.serverAuthType !== "none") {
			process.stdout.write(
				"Ensure MEM0_SERVER_API_KEY is exported in Antigravity's environment.\n",
			);
		}
	}
	process.stdout.write(
		"Next: Antigravity discovers global/workspace plugins automatically on your next turn (or run `agy plugin enable antigravity-mem0` / toggle it under Customizations > Plugins).\n",
	);
	return 0;
}

async function handleConfigure(values) {
	const interactive = isInteractive(values);
	const baseConfig = loadConfig();
	const existingSecrets = readStoredSecrets();
	const dataDir = resolveDataDir();

	const result = interactive
		? await runInteractiveConfiguration(values, baseConfig, existingSecrets)
		: buildConfigAndSecretsFromFlags(values, baseConfig, existingSecrets);

	if (interactive) {
		printRedactedSummary({
			targetDir: null,
			dataDir,
			config: result.config,
			secrets: result.secrets,
			storeSecrets: result.storeSecrets,
		});
		const confirmed = await promptConfirm("Save updated configuration?", true);
		if (!confirmed) {
			process.stdout.write("Aborted.\n");
			return 0;
		}
	}

	const written = writeInstalledConfigAndSecrets({
		config: result.config,
		secrets: result.secrets,
		storeSecrets: result.storeSecrets,
	});

	const doctorReport = await runDoctor({
		pluginDir: values.dir ? resolveTargetDir({ dir: values.dir }) : undefined,
		checkAbi: false,
	});

	if (values.json) {
		process.stdout.write(
			`${JSON.stringify(
				{
					configured: true,
					configPath: written.configPath,
					secretsPath: written.secretsPath,
					doctor: doctorReport,
				},
				null,
				2,
			)}\n`,
		);
		return 0;
	}

	process.stdout.write(`Updated ${written.configPath}\n`);
	if (written.secretsPath) {
		process.stdout.write(`Updated ${written.secretsPath} (mode 0600)\n`);
	}
	printDoctorReport(doctorReport);
	return 0;
}

async function main() {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2),
		allowPositionals: true,
		options: {
			scope: { type: "string" },
			dir: { type: "string" },
			mode: { type: "string" },
			"qdrant-url": { type: "string" },
			"qdrant-collection": { type: "string" },
			"qdrant-dimensions": { type: "string" },
			"qdrant-api-key": { type: "string" },
			"llm-base-url": { type: "string" },
			"llm-api-key": { type: "string" },
			"embed-model": { type: "string" },
			"extract-model": { type: "string" },
			"server-url": { type: "string" },
			"server-auth": { type: "string" },
			"server-api-key": { type: "string" },
			"user-id": { type: "string" },
			"agent-id": { type: "string" },
			"store-secrets": { type: "string" },
			recall: { type: "string" },
			capture: { type: "string" },
			"node-bin": { type: "string" },
			"skip-npm-install": { type: "boolean", default: false },
			yes: { type: "boolean", short: "y", default: false },
			"non-interactive": { type: "boolean", default: false },
			json: { type: "boolean", default: false },
			reason: { type: "string" },
			"purge-data": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
			version: { type: "boolean", short: "v", default: false },
		},
	});

	if (values.version) {
		process.stdout.write(`${VERSION}\n`);
		return 0;
	}

	const command = positionals[0];
	if (values.help || !command) {
		printHelp();
		return 0;
	}

	switch (command) {
		case "install":
			return handleInstall(values);
		case "configure":
			return handleConfigure(values);
		case "doctor": {
			const pluginDir = values.dir ? resolveTargetDir({ dir: values.dir }) : undefined;
			const report = await runDoctor({ pluginDir });
			if (values.json) {
				process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
			} else {
				printDoctorReport(report);
			}
			return report.ok ? 0 : 1;
		}
		case "status": {
			const status = await runStatus();
			if (values.json) {
				process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
			} else {
				printStatusReport(status);
			}
			return 0;
		}
		case "pause": {
			const state = setPaused(true, values.reason || "");
			if (values.json) {
				process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
			} else {
				process.stdout.write(
					`Automatic Mem0 recall and capture paused${state.reason ? ` (${state.reason})` : ""}. Existing memories remain intact and searchable.\n`,
				);
			}
			return 0;
		}
		case "resume": {
			const state = setPaused(false, "");
			if (values.json) {
				process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
			} else {
				process.stdout.write("Automatic Mem0 recall and capture resumed.\n");
			}
			return 0;
		}
		case "uninstall": {
			const scope = values.scope ? values.scope.trim().toLowerCase() : "global";
			if (scope !== "global" && scope !== "workspace") {
				throw new Error(`Invalid --scope "${values.scope}" (expected global or workspace)`);
			}
			const targetDir = resolveTargetDir({ scope, dir: values.dir || "" });
			const interactive = isInteractive(values);
			if (interactive && !values.yes) {
				const confirmed = await promptConfirm(`Remove plugin directory ${targetDir}?`, false);
				if (!confirmed) {
					process.stdout.write("Aborted.\n");
					return 0;
				}
			}
			const outcome = await runUninstall({
				targetDir,
				purgeData: Boolean(values["purge-data"]),
				yes: Boolean(values.yes || values["non-interactive"]),
				interactive,
				confirmFn: promptConfirm,
			});
			if (values.json) {
				process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
			} else {
				process.stdout.write(
					outcome.removedPluginDir
						? `Removed plugin directory: ${outcome.pluginDir}\n`
						: `Plugin directory not present: ${outcome.pluginDir}\n`,
				);
				process.stdout.write(
					outcome.removedDataDir
						? `Removed local plugin data: ${outcome.dataDir}\n`
						: `Preserved local plugin data: ${outcome.dataDir}\n`,
				);
				process.stdout.write("Note: Your Qdrant collection and remote Mem0 memories were not modified.\n");
			}
			return 0;
		}
		default:
			process.stderr.write(`Unknown command "${command}". Run "antigravity-mem0 --help" for usage.\n`);
			return 2;
	}
}

try {
	const exitCode = await main();
	process.exitCode = exitCode;
} catch (error) {
	process.stderr.write(`Error: ${error?.message ?? String(error)}\n`);
	process.exitCode = 1;
}
