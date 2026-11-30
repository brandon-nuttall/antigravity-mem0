import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
	createMemoryEngine,
	loadConfig,
	PLUGIN_ROOT,
	resolveSecrets,
} from "../src/mem0-core.mjs";

const SMOKE_COL = "antigravity_mem0_smoke_test";

const cfg = loadConfig();
const secrets = resolveSecrets(cfg);
if (!secrets.llmApiKey) {
	console.error(
		"Set MEM0_LLM_API_KEY (or OPENAI_API_KEY) plus MEM0_QDRANT_URL / MEM0_LLM_BASE_URL / MEM0_QDRANT_DIMENSIONS to run smoke tests.",
	);
	process.exit(1);
}

const QDRANT_URL = cfg.qdrantUrl.replace(/\/+$/, "");
const qdrantHeaders = secrets.qdrantApiKey ? { "api-key": secrets.qdrantApiKey } : {};

async function qdrantScroll(collection) {
	const res = await fetch(`${QDRANT_URL}/collections/${encodeURIComponent(collection)}/points/scroll`, {
		method: "POST",
		headers: { ...qdrantHeaders, "Content-Type": "application/json" },
		body: JSON.stringify({ limit: 100, with_payload: true }),
	});
	if (!res.ok) return [];
	const data = await res.json();
	return data?.result?.points ?? [];
}

async function qdrantDeleteCollection(collection) {
	await fetch(`${QDRANT_URL}/collections/${encodeURIComponent(collection)}`, {
		method: "DELETE",
		headers: qdrantHeaders,
	}).catch(() => {});
}

function runHook(scriptRelPath, stdinPayload, envOverrides, cwd) {
	return new Promise((resolve, reject) => {
		const t0 = performance.now();
		const child = spawn(process.execPath, ["--no-deprecation", path.join(PLUGIN_ROOT, scriptRelPath)], {
			cwd,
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
		child.on("close", (code) => {
			resolve({ code, stdout, stderr, elapsedMs: performance.now() - t0 });
		});
		child.stdin.write(JSON.stringify(stdinPayload));
		child.stdin.end();
	});
}

const tempPluginData = mkdtempSync(path.join(tmpdir(), "agymem0-smoke-data-"));
const tempCwd = mkdtempSync(path.join(tmpdir(), "agymem0-smoke-cwd-"));
let mcpClient = null;

try {
	await qdrantDeleteCollection(SMOKE_COL);
	await qdrantDeleteCollection(`${SMOKE_COL}_entities`);

	const smokeEnv = {
		...process.env,
		PLUGIN_DATA: tempPluginData,
		MEM0_USER_ID: "smoke-user",
		MEM0_QDRANT_COLLECTION: SMOKE_COL,
		MEM0_TELEMETRY: "false",
	};

	const transport = new StdioClientTransport({
		command: process.execPath,
		args: ["--no-deprecation", path.join(PLUGIN_ROOT, "src", "mcp-server.mjs")],
		env: smokeEnv,
		cwd: tempCwd,
	});
	mcpClient = new Client({ name: "antigravity-mem0-smoke", version: "0.1.0" });
	await mcpClient.connect(transport);

	const listed = await mcpClient.listTools();
	assert.deepEqual(listed.tools.map((t) => t.name).sort(), [
		"mem0_delete",
		"mem0_remember",
		"mem0_search",
		"mem0_status",
	]);

	const remembered = await mcpClient.callTool({
		name: "mem0_remember",
		arguments: { text: "The backend service uses PostgreSQL 16 with TypeScript strict mode." },
	});
	assert.ok(!remembered.isError);
	const rememberData = JSON.parse(remembered.content[0].text);
	assert.ok(rememberData.stored >= 1);

	const searched = await mcpClient.callTool({
		name: "mem0_search",
		arguments: { query: "database TypeScript", topK: 5 },
	});
	assert.ok(!searched.isError);
	const searchData = JSON.parse(searched.content[0].text);
	assert.ok(searchData.results.length >= 1);

	assert.equal(existsSync(path.join(tempPluginData, "mem0-history.db")), true);
	assert.equal(existsSync(path.join(tempCwd, "memory.db")), false);

	// Verify dimension guard rejects wrong dimensions against the created smoke collection
	const wrongDims = {
		...cfg,
		qdrantCollection: SMOKE_COL,
		qdrantDimensions: cfg.qdrantDimensions === 1536 ? 384 : 1536,
	};
	assert.equal(await createMemoryEngine(wrongDims, { readOnly: true }), null);

	// Verify PreInvocation recall + same-turn dedup
	const transcriptFile = path.join(tempPluginData, "transcript.jsonl");
	writeFileSync(
		transcriptFile,
		JSON.stringify({
			step_index: 0,
			type: "USER_INPUT",
			source: "USER_EXPLICIT",
			content: "<USER_REQUEST>\nWhich database does the backend use?\n</USER_REQUEST>",
		}) + "\n",
	);

	const recall1 = await runHook(
		"src/hook-pre-invocation.mjs",
		{
			conversationId: "smoke-conv",
			transcriptPath: transcriptFile,
			lastUserInput: "Which database does the backend use?",
		},
		smokeEnv,
		PLUGIN_ROOT,
	);
	assert.equal(recall1.code, 0);
	const out1 = JSON.parse(recall1.stdout.trim());
	assert.ok(out1.injectSteps?.[0]?.systemMessage?.systemMessage?.includes("## Mem0 Memory"));

	const recall2 = await runHook(
		"src/hook-pre-invocation.mjs",
		{
			conversationId: "smoke-conv",
			transcriptPath: transcriptFile,
			lastUserInput: "Which database does the backend use?",
		},
		smokeEnv,
		PLUGIN_ROOT,
	);
	assert.equal(recall2.code, 0);
	assert.deepEqual(JSON.parse(recall2.stdout.trim()), {});

	// Verify delete removes point
	const targetId = searchData.results[0].id;
	const deleted = await mcpClient.callTool({ name: "mem0_delete", arguments: { id: targetId } });
	assert.ok(!deleted.isError);
	const remaining = await qdrantScroll(SMOKE_COL);
	assert.equal(remaining.some((p) => String(p.id) === String(targetId)), false);

	console.log("ALL GENERIC SMOKE TESTS PASSED");
} finally {
	if (mcpClient) await mcpClient.close().catch(() => {});
	await qdrantDeleteCollection(SMOKE_COL);
	await qdrantDeleteCollection(`${SMOKE_COL}_entities`);
	rmSync(tempPluginData, { recursive: true, force: true });
	rmSync(tempCwd, { recursive: true, force: true });
}
