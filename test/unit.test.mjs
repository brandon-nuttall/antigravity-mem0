import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { buildQdrantClientOptions } from "../src/backends/oss-backend.mjs";
import { acquireLock, isProcessAlive, releaseLock } from "../src/capture-worker.mjs";
import {
	extractUserText,
	getBreakerState,
	getPauseState,
	isBreakerOpen,
	isPaused,
	loadConfig,
	parseTranscript,
	PLUGIN_ROOT,
	recordFailure,
	recordSuccess,
	redactConfig,
	redactUrl,
	renderMemories,
	resolveSecrets,
	resolveSecretsWithSources,
	setPaused,
	truncateSentence,
	writeSecrets,
} from "../src/mem0-core.mjs";

function withEnv(vars, fn) {
	const prev = {};
	for (const key of Object.keys(vars)) {
		prev[key] = process.env[key];
		if (vars[key] === undefined) delete process.env[key];
		else process.env[key] = vars[key];
	}
	try {
		return fn();
	} finally {
		for (const key of Object.keys(vars)) {
			if (prev[key] === undefined) delete process.env[key];
			else process.env[key] = prev[key];
		}
	}
}

function runScriptWithStdin(relPath, payload, envOverrides) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--no-deprecation", path.join(PLUGIN_ROOT, relPath)], {
			cwd: PLUGIN_ROOT,
			env: { ...process.env, ...envOverrides },
			stdio: ["pipe", "pipe", "pipe"],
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
		child.stdin.write(JSON.stringify(payload));
		child.stdin.end();
	});
}

describe("antigravity-mem0 unit tests", () => {
	let tempDir;

	beforeEach(() => {
		tempDir = mkdtempSync(path.join(tmpdir(), "agymem0-unit-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("extractUserText extracts USER_REQUEST and filters internal blocks", () => {
		const wrapped =
			"<USER_REQUEST>\nSummarize our PostgreSQL migration plan.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime: now\n</ADDITIONAL_METADATA>";
		assert.equal(extractUserText(wrapped), "Summarize our PostgreSQL migration plan.");

		const plainWithMeta = "Check unit tests\n<ADDITIONAL_METADATA>\n2026\n</ADDITIONAL_METADATA>";
		assert.equal(extractUserText(plainWithMeta), "Check unit tests");

		assert.equal(extractUserText("## Mem0 Memory\n- something"), "");
		assert.equal(extractUserText("[plan review due] hand back"), "");
		assert.equal(extractUserText("   "), "");
		assert.equal(extractUserText(null), "");
	});

	it("truncateSentence cuts at last sentence boundary past 40% of cap", () => {
		const short = "Keep this intact.";
		assert.equal(truncateSentence(short, 100), short);

		const text =
			"First sentence stays completely intact here. Second sentence pushes past the budget significantly so it should be trimmed.";
		const out = truncateSentence(text, 65);
		assert.equal(out, "First sentence stays completely intact here.");

		const noPunctuation = "a".repeat(120);
		assert.equal(truncateSentence(noPunctuation, 50).length, 50);
	});

	it("renderMemories formats bulleted markdown and enforces maxChars", () => {
		assert.equal(renderMemories([]), "");
		const rendered = renderMemories([
			{ memory: "Uses   TypeScript strict mode." },
			{ memory: "Prefers PostgreSQL over MySQL." },
		]);
		assert.ok(rendered.startsWith("## Mem0 Memory\n"));
		assert.ok(rendered.includes("- Uses TypeScript strict mode."));
		assert.ok(rendered.includes("- Prefers PostgreSQL over MySQL."));

		const capped = renderMemories([{ memory: "x".repeat(500) }], 180);
		assert.ok(capped.endsWith("…"));
		assert.ok(capped.length <= 181);
	});

	it("parseTranscript extracts latest turn, detects injected memory, and skips tool-only replies", () => {
		const transcriptPath = path.join(tempDir, "transcript.jsonl");
		const rows = [
			{
				step_index: 0,
				type: "USER_INPUT",
				source: "USER_EXPLICIT",
				content: "<USER_REQUEST>\nFirst question\n</USER_REQUEST>",
			},
			{
				step_index: 1,
				type: "PLANNER_RESPONSE",
				source: "MODEL",
				content: "First answer",
			},
			{
				step_index: 2,
				type: "USER_INPUT",
				source: "USER_EXPLICIT",
				content: "<USER_REQUEST>\nSecond question about Rust\n</USER_REQUEST>",
			},
			{
				step_index: 3,
				type: "SYSTEM_MESSAGE",
				source: "SYSTEM",
				content: "## Mem0 Memory\n- Prefers Rust for CLI tools.",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				source: "MODEL",
				content: "Interim reasoning",
				tool_calls: [{ name: "run_command" }],
			},
			{
				step_index: 5,
				type: "PLANNER_RESPONSE",
				source: "MODEL",
				content: "Final answer about Rust.",
			},
		];
		writeFileSync(transcriptPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

		const parsed = parseTranscript(transcriptPath);
		assert.equal(parsed.lastUserStepIdx, 2);
		assert.equal(parsed.lastUserText, "Second question about Rust");
		assert.equal(parsed.hasMemoryAfterLastUser, true);
		assert.equal(parsed.assistantReply, "Final answer about Rust.");
	});

	it("loadConfig honors precedence and validates mode/server config", () => {
		writeFileSync(
			path.join(tempDir, "config.json"),
			JSON.stringify({
				mode: "server",
				userId: "alice",
				qdrantUrl: "http://localhost:6333",
				qdrantCollection: "team_mem",
				qdrantDimensions: 768,
				serverUrl: "http://127.0.0.1:8000",
				serverAuthType: "api-key",
				serverTimeoutMs: 3200,
				recallTopK: 8,
			}),
		);

		withEnv(
			{
				PLUGIN_DATA: tempDir,
				MEM0_MODE: undefined,
				MEM0_USER_ID: undefined,
				MEM0_QDRANT_COLLECTION: "override_col",
				MEM0_QDRANT_DIMENSIONS: "1024",
				MEM0_SERVER_URL: "http://127.0.0.1:9000",
				MEM0_SERVER_AUTH_TYPE: "bearer",
				MEM0_SERVER_TIMEOUT_MS: "4500",
				MEM0_RECALL_ENABLED: "false",
			},
			() => {
				const cfg = loadConfig();
				assert.equal(cfg.mode, "server");
				assert.equal(cfg.userId, "alice");
				assert.equal(cfg.qdrantUrl, "http://localhost:6333");
				assert.equal(cfg.qdrantCollection, "override_col");
				assert.equal(cfg.qdrantDimensions, 1024);
				assert.equal(cfg.serverUrl, "http://127.0.0.1:9000");
				assert.equal(cfg.serverAuthType, "bearer");
				assert.equal(cfg.serverTimeoutMs, 4500);
				assert.equal(cfg.recallTopK, 8);
				assert.equal(cfg.recallEnabled, false);
			},
		);

		writeFileSync(path.join(tempDir, "config.json"), JSON.stringify({ userId: "" }));
		withEnv(
			{
				PLUGIN_DATA: tempDir,
				MEM0_MODE: "invalid_mode",
				MEM0_USER_ID: undefined,
				USER: "fallback-user",
			},
			() => {
				const cfg = loadConfig();
				assert.equal(cfg.mode, "oss");
				assert.equal(cfg.userId, "fallback-user");
			},
		);
	});

	it("circuit breaker opens after 3 failures, reports state, and resets on success", () => {
		withEnv({ PLUGIN_DATA: tempDir }, () => {
			assert.equal(isBreakerOpen(), false);
			assert.equal(getBreakerState().failures, 0);
			recordFailure(new Error("err 1"));
			assert.equal(isBreakerOpen(), false);
			recordFailure(new Error("err 2"));
			assert.equal(isBreakerOpen(), false);
			recordFailure(new Error("err 3"));
			assert.equal(isBreakerOpen(), true);
			const state = getBreakerState();
			assert.equal(state.open, true);
			assert.equal(state.failures, 3);
			assert.equal(state.lastError, "err 3");
			assert.ok(state.remainingMs > 0);
			recordSuccess();
			assert.equal(isBreakerOpen(), false);
			assert.equal(getBreakerState().failures, 0);
		});
	});

	it("resolveSecrets follows env > secrets.json (0600) > fallbackSecretsFile precedence", () => {
		const fallbackPath = path.join(tempDir, "mem0.json");
		writeFileSync(
			fallbackPath,
			JSON.stringify({
				oss: {
					vector_store: { config: { api_key: "qdrant-fallback-key" } },
					embedder: { config: { api_key: "llm-fallback-key" } },
				},
			}),
		);

		withEnv(
			{
				PLUGIN_DATA: tempDir,
				MEM0_QDRANT_API_KEY: undefined,
				MEM0_LLM_API_KEY: undefined,
				OPENAI_API_KEY: undefined,
				MEM0_SERVER_API_KEY: undefined,
			},
			() => {
				// Tier 3: fallbackSecretsFile
				let res = resolveSecretsWithSources({ fallbackSecretsFile: fallbackPath });
				assert.equal(res.secrets.qdrantApiKey, "qdrant-fallback-key");
				assert.equal(res.sources.qdrantApiKey, "fallbackSecretsFile");
				assert.equal(res.secrets.llmApiKey, "llm-fallback-key");
				assert.equal(res.sources.llmApiKey, "fallbackSecretsFile");
				assert.equal(res.sources.serverApiKey, "unset");

				// Tier 2: $PLUGIN_DATA/secrets.json with 0600 mode overrides fallback
				const secFile = writeSecrets(
					{
						qdrantApiKey: "qdrant-stored-key",
						llmApiKey: "llm-stored-key",
						serverApiKey: "server-stored-key",
					},
					tempDir,
				);
				assert.equal(statSync(secFile).mode & 0o777, 0o600);

				res = resolveSecretsWithSources({ fallbackSecretsFile: fallbackPath });
				assert.equal(res.secrets.qdrantApiKey, "qdrant-stored-key");
				assert.equal(res.sources.qdrantApiKey, "secrets.json");
				assert.equal(res.secrets.llmApiKey, "llm-stored-key");
				assert.equal(res.sources.llmApiKey, "secrets.json");
				assert.equal(res.secrets.serverApiKey, "server-stored-key");
				assert.equal(res.sources.serverApiKey, "secrets.json");
			},
		);

		// Tier 1: Env vars override secrets.json
		withEnv(
			{
				PLUGIN_DATA: tempDir,
				MEM0_QDRANT_API_KEY: "qdrant-env-key",
				MEM0_LLM_API_KEY: undefined,
				OPENAI_API_KEY: "test-openai-key",
				MEM0_SERVER_API_KEY: "server-env-key",
			},
			() => {
				const secrets = resolveSecrets({ fallbackSecretsFile: fallbackPath });
				assert.equal(secrets.qdrantApiKey, "qdrant-env-key");
				assert.equal(secrets.llmApiKey, "test-openai-key");
				assert.equal(secrets.serverApiKey, "server-env-key");
			},
		);
	});

	it("setPaused/isPaused/getPauseState persist pause state atomically with 0600 permissions", () => {
		withEnv({ PLUGIN_DATA: tempDir }, () => {
			assert.equal(isPaused(), false);
			assert.deepEqual(getPauseState(), { paused: false, reason: "", updatedAt: null });

			const paused = setPaused(true, "private debugging");
			assert.equal(paused.paused, true);
			assert.equal(paused.reason, "private debugging");
			assert.equal(isPaused(), true);
			assert.equal(statSync(path.join(tempDir, "paused.json")).mode & 0o777, 0o600);

			const resumed = setPaused(false);
			assert.equal(resumed.paused, false);
			assert.equal(resumed.reason, "");
			assert.equal(isPaused(), false);
		});
	});

	it("redactConfig masks URL credentials and never exposes secret values", () => {
		assert.equal(redactUrl("http://alice:supersecret@localhost:6333/col"), "http://alice:***@localhost:6333/col");
		const redacted = redactConfig(
			{
				mode: "server",
				userId: "alice",
				qdrantUrl: "http://user:qpass@localhost:6333",
				llmBaseUrl: "https://api.openai.com/v1",
				serverUrl: "http://svc:spass@localhost:8000",
				customApiKey: "must-not-leak",
			},
			{
				secrets: {
					qdrantApiKey: "secret-q",
					llmApiKey: "",
					serverApiKey: "secret-s",
				},
				sources: {
					qdrantApiKey: "env",
					llmApiKey: "unset",
					serverApiKey: "secrets.json",
				},
			},
		);
		const serialized = JSON.stringify(redacted);
		assert.equal(serialized.includes("supersecret"), false);
		assert.equal(serialized.includes("qpass"), false);
		assert.equal(serialized.includes("spass"), false);
		assert.equal(serialized.includes("must-not-leak"), false);
		assert.equal(serialized.includes("secret-q"), false);
		assert.equal(serialized.includes("secret-s"), false);
		assert.equal(redacted.secrets.qdrantApiKeySet, true);
		assert.equal(redacted.secrets.llmApiKeySet, false);
		assert.equal(redacted.secrets.serverApiKeySet, true);
		assert.equal(redacted.secrets.sources.serverApiKey, "secrets.json");
	});

	it("PreInvocation and Stop hooks fast-path immediately when paused", async () => {
		withEnv({ PLUGIN_DATA: tempDir }, () => {
			setPaused(true, "paused for test");
		});
		const transcriptPath = path.join(tempDir, "transcript.jsonl");
		writeFileSync(
			transcriptPath,
			[
				JSON.stringify({
					step_index: 0,
					type: "USER_INPUT",
					source: "USER_EXPLICIT",
					content: "<USER_REQUEST>\nRemember that I prefer Rust over Go.\n</USER_REQUEST>",
				}),
				JSON.stringify({
					step_index: 1,
					type: "PLANNER_RESPONSE",
					source: "MODEL",
					content: "Understood, I will keep your Rust preference in mind for CLI projects.",
				}),
			].join("\n") + "\n",
		);

		const preRes = await runScriptWithStdin(
			"src/hook-pre-invocation.mjs",
			{
				conversationId: "paused-conv",
				transcriptPath,
				lastUserInput: "Remember that I prefer Rust over Go.",
			},
			{ PLUGIN_DATA: tempDir },
		);
		assert.equal(preRes.code, 0);
		assert.deepEqual(JSON.parse(preRes.stdout.trim()), {});

		const stopRes = await runScriptWithStdin(
			"src/hook-stop.mjs",
			{
				conversationId: "paused-conv",
				transcriptPath,
				terminationReason: "NO_TOOL_CALL",
			},
			{ PLUGIN_DATA: tempDir },
		);
		assert.equal(stopRes.code, 0);
		assert.deepEqual(JSON.parse(stopRes.stdout.trim()), { decision: "allow" });
		assert.equal(existsSync(path.join(tempDir, "queue")), false);
	});

	it("acquireLock respects live PIDs even past staleLockMs and recovers dead PIDs or stale corrupt locks", () => {
		const lockFile = path.join(tempDir, "conv.lock");

		// 1. Live PID lock older than staleLockMs must NOT be stolen
		writeFileSync(lockFile, JSON.stringify({ pid: 424242, createdAt: Date.now() - 600_000 }));
		const pastDate = new Date(Date.now() - 600_000);
		utimesSync(lockFile, pastDate, pastDate);
		assert.equal(acquireLock(lockFile, { staleLockMs: 1000, isAlive: () => true }), false);
		assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).pid, 424242);

		// 2. Dead PID lock is reclaimed immediately and owned by current process
		assert.equal(acquireLock(lockFile, { staleLockMs: 600_000, isAlive: () => false }), true);
		assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).pid, process.pid);

		// 3. releaseLock never removes a lock owned by another PID
		releaseLock(lockFile, process.pid + 1);
		assert.equal(existsSync(lockFile), true);
		releaseLock(lockFile, process.pid);
		assert.equal(existsSync(lockFile), false);

		// 4. Corrupt lockfile is kept while fresh, reclaimed once stale
		writeFileSync(lockFile, "{corrupt");
		assert.equal(acquireLock(lockFile, { staleLockMs: 60_000 }), false);
		utimesSync(lockFile, pastDate, pastDate);
		assert.equal(acquireLock(lockFile, { staleLockMs: 1000 }), true);
		releaseLock(lockFile, process.pid);
		assert.equal(existsSync(lockFile), false);

		assert.equal(isProcessAlive(process.pid), true);
		assert.equal(isProcessAlive(-1), false);
	});

	it("buildQdrantClientOptions disables version compatibility warnings and passes apiKey conditionally", () => {
		assert.deepEqual(buildQdrantClientOptions({ qdrantUrl: "http://localhost:6333" }, ""), {
			url: "http://localhost:6333",
			checkCompatibility: false,
		});
		assert.deepEqual(buildQdrantClientOptions({ qdrantUrl: "http://localhost:6333" }, "q-secret"), {
			url: "http://localhost:6333",
			apiKey: "q-secret",
			checkCompatibility: false,
		});
	});
});
