import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
	extractUserText,
	isBreakerOpen,
	loadConfig,
	parseTranscript,
	recordFailure,
	recordSuccess,
	renderMemories,
	resolveSecrets,
	truncateSentence,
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

	it("loadConfig honors precedence: defaults < dataDir/config.json < MEM0_* env vars", () => {
		writeFileSync(
			path.join(tempDir, "config.json"),
			JSON.stringify({
				userId: "alice",
				qdrantUrl: "http://localhost:6333",
				qdrantCollection: "team_mem",
				qdrantDimensions: 768,
				recallTopK: 8,
			}),
		);

		withEnv(
			{
				PLUGIN_DATA: tempDir,
				MEM0_USER_ID: undefined,
				MEM0_QDRANT_COLLECTION: "override_col",
				MEM0_QDRANT_DIMENSIONS: "1024",
				MEM0_RECALL_ENABLED: "false",
			},
			() => {
				const cfg = loadConfig();
				assert.equal(cfg.userId, "alice");
				assert.equal(cfg.qdrantUrl, "http://localhost:6333");
				assert.equal(cfg.qdrantCollection, "override_col");
				assert.equal(cfg.qdrantDimensions, 1024);
				assert.equal(cfg.recallTopK, 8);
				assert.equal(cfg.recallEnabled, false);
			},
		);

		writeFileSync(path.join(tempDir, "config.json"), JSON.stringify({ userId: "" }));
		withEnv(
			{
				PLUGIN_DATA: tempDir,
				MEM0_USER_ID: undefined,
				USER: "fallback-user",
			},
			() => {
				const cfg = loadConfig();
				assert.equal(cfg.userId, "fallback-user");
			},
		);
	});

	it("circuit breaker opens after 3 failures and resets on success", () => {
		withEnv({ PLUGIN_DATA: tempDir }, () => {
			assert.equal(isBreakerOpen(), false);
			recordFailure(new Error("err 1"));
			assert.equal(isBreakerOpen(), false);
			recordFailure(new Error("err 2"));
			assert.equal(isBreakerOpen(), false);
			recordFailure(new Error("err 3"));
			assert.equal(isBreakerOpen(), true);
			recordSuccess();
			assert.equal(isBreakerOpen(), false);
		});
	});

	it("resolveSecrets allows optional Qdrant key and falls back to OPENAI_API_KEY or fallbackSecretsFile", () => {
		withEnv(
			{
				MEM0_QDRANT_API_KEY: undefined,
				MEM0_LLM_API_KEY: undefined,
				OPENAI_API_KEY: "sk-openai-test",
			},
			() => {
				const secrets = resolveSecrets({ fallbackSecretsFile: "" });
				assert.equal(secrets.qdrantApiKey, "");
				assert.equal(secrets.llmApiKey, "sk-openai-test");
			},
		);

		const fallbackPath = path.join(tempDir, "mem0.json");
		writeFileSync(
			fallbackPath,
			JSON.stringify({
				oss: {
					vector_store: { config: { api_key: "qdrant-file-key" } },
					embedder: { config: { api_key: "llm-file-key" } },
				},
			}),
		);
		withEnv(
			{
				MEM0_QDRANT_API_KEY: undefined,
				MEM0_LLM_API_KEY: undefined,
				OPENAI_API_KEY: undefined,
			},
			() => {
				const secrets = resolveSecrets({ fallbackSecretsFile: fallbackPath });
				assert.equal(secrets.qdrantApiKey, "qdrant-file-key");
				assert.equal(secrets.llmApiKey, "llm-file-key");
			},
		);
	});
});
