import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
	checkOssHealth,
	checkServerHealth,
	createBackend,
	verifyQdrantDimensions,
} from "../src/backends/index.mjs";
import { PLUGIN_ROOT, recordFailure, setPaused } from "../src/mem0-core.mjs";

async function startMockServer(handler) {
	const server = http.createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) {
			body += chunk;
		}
		let parsedBody = null;
		if (body.trim()) {
			try {
				parsedBody = JSON.parse(body);
			} catch {
				parsedBody = body;
			}
		}
		await handler(req, res, parsedBody);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	return {
		server,
		url: `http://127.0.0.1:${address.port}`,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

function withEnv(vars, fn) {
	const prev = {};
	for (const key of Object.keys(vars)) {
		prev[key] = process.env[key];
		if (vars[key] === undefined) delete process.env[key];
		else process.env[key] = vars[key];
	}
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			for (const key of Object.keys(vars)) {
				if (prev[key] === undefined) delete process.env[key];
				else process.env[key] = prev[key];
			}
		});
}

function runHook(relPath, stdinPayload, envOverrides) {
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
		child.stdin.write(JSON.stringify(stdinPayload));
		child.stdin.end();
	});
}

describe("server backend, Qdrant dim guard, MCP stdio, and hooks", () => {
	let tempDir;
	const cleanups = [];

	beforeEach(() => {
		tempDir = mkdtempSync(path.join(tmpdir(), "agymem0-srv-"));
	});

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			await fn().catch(() => {});
		}
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("server backend supports search (array & object), add, delete(id), auth headers, and empty-ID guard", async () => {
		const requests = [];
		const mock = await startMockServer((req, res, body) => {
			requests.push({ method: req.method, url: req.url, headers: req.headers, body });
			res.setHeader("Content-Type", "application/json");
			if (req.url === "/configure" && req.method === "GET") {
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			if (req.url === "/search" && req.method === "POST") {
				if (body?.query === "bare-array") {
					res.end(JSON.stringify([{ id: "mem-arr", memory: "Uses bare array", score: 0.91 }]));
				} else {
					res.end(JSON.stringify({ results: [{ id: "mem-obj", memory: "Uses PostgreSQL", score: 0.88 }] }));
				}
				return;
			}
			if (req.url === "/memories" && req.method === "POST") {
				res.end(JSON.stringify({ results: [{ id: "mem-new", memory: "Prefers strict TypeScript." }] }));
				return;
			}
			if (req.url === "/memories/mem-new" && req.method === "DELETE") {
				res.end(JSON.stringify({ message: "Deleted mem-new" }));
				return;
			}
			res.statusCode = 404;
			res.end(JSON.stringify({ error: "not found" }));
		});
		cleanups.push(mock.close);

		// X-API-Key auth
		await withEnv({ PLUGIN_DATA: tempDir, MEM0_SERVER_API_KEY: "api-key-val" }, async () => {
			const backend = await createBackend({
				mode: "server",
				serverUrl: mock.url,
				serverAuthType: "api-key",
				serverTimeoutMs: 2000,
				userId: "alice",
				agentId: "",
				metadataSource: "antigravity",
				metadataChannel: "agy",
				recallTopK: 5,
				recallThreshold: 0.2,
			});
			assert.equal(backend.mode, "server");

			const health = await backend.healthCheck();
			assert.equal(health.ok, true);
			assert.equal(health.status, "ok");

			const s1 = await backend.search("postgres", { topK: 3, threshold: 0.3 });
			assert.equal(s1.results[0].id, "mem-obj");

			const s2 = await backend.search("bare-array");
			assert.equal(s2.results[0].id, "mem-arr");

			const added = await backend.add([{ role: "user", content: "I use strict TypeScript." }]);
			assert.equal(added.results[0].id, "mem-new");

			const del = await backend.delete("mem-new");
			assert.equal(del.deleted, "mem-new");

			await assert.rejects(() => backend.delete(""), /non-empty string/);
			await assert.rejects(() => backend.delete("   "), /non-empty string/);
			await backend.close();
		});

		assert.equal(requests[0].headers["x-api-key"], "api-key-val");
		assert.equal(requests[1].body.top_k, 3);
		assert.equal(requests[1].body.threshold, 0.3);
		assert.deepEqual(requests[1].body.filters, { user_id: "alice" });
		assert.equal("agent_id" in requests[3].body, false);
		assert.equal(requests.length, 5); // empty/whitespace deletes did not hit HTTP

		// Bearer auth + explicit agent_id
		await withEnv({ PLUGIN_DATA: tempDir, MEM0_SERVER_API_KEY: "bearer-val" }, async () => {
			const backend = await createBackend({
				mode: "server",
				serverUrl: mock.url,
				serverAuthType: "bearer",
				serverTimeoutMs: 2000,
				userId: "alice",
				agentId: "agy-isolated",
				metadataSource: "antigravity",
				metadataChannel: "agy",
				recallTopK: 5,
				recallThreshold: 0.2,
			});
			await backend.add([{ role: "user", content: "Isolated note." }]);
			const lastReq = requests[requests.length - 1];
			assert.equal(lastReq.headers.authorization, "Bearer bearer-val");
			assert.equal(lastReq.body.agent_id, "agy-isolated");
		});
	});

	it("server healthCheck distinguishes 200, /memories fallback, 401 auth_error, and unreachable, and enforces timeout", async () => {
		const fallbackMock = await startMockServer((req, res) => {
			res.setHeader("Content-Type", "application/json");
			if (req.url === "/configure") {
				res.statusCode = 404;
				res.end(JSON.stringify({ detail: "Not Found" }));
				return;
			}
			if (req.url.startsWith("/memories?user_id=alice")) {
				if (req.headers.authorization !== "Bearer valid-tok") {
					res.statusCode = 401;
					res.end(JSON.stringify({ detail: "Unauthorized" }));
					return;
				}
				res.end(JSON.stringify({ results: [] }));
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
		cleanups.push(fallbackMock.close);

		const okHealth = await checkServerHealth(
			{ serverUrl: fallbackMock.url, serverAuthType: "bearer", userId: "alice", serverTimeoutMs: 1500 },
			{ serverApiKey: "valid-tok" },
		);
		assert.equal(okHealth.ok, true);
		assert.equal(okHealth.status, "ok");
		assert.equal(okHealth.endpoint, "/memories");

		const badAuth = await checkServerHealth(
			{ serverUrl: fallbackMock.url, serverAuthType: "bearer", userId: "alice", serverTimeoutMs: 1500 },
			{ serverApiKey: "wrong-tok" },
		);
		assert.equal(badAuth.ok, false);
		assert.equal(badAuth.status, "auth_error");
		assert.equal(badAuth.statusCode, 401);

		// Unreachable port
		const probe = await startMockServer((_req, res) => res.end());
		const closedUrl = probe.url;
		await probe.close();
		const unreachable = await checkServerHealth(
			{ serverUrl: closedUrl, serverAuthType: "none", userId: "alice", serverTimeoutMs: 500 },
			{ serverApiKey: "" },
		);
		assert.equal(unreachable.ok, false);
		assert.equal(unreachable.status, "unreachable");

		// Timeout test
		const slowMock = await startMockServer(async (_req, res) => {
			await new Promise((r) => setTimeout(r, 400));
			res.end(JSON.stringify({ results: [] }));
		});
		cleanups.push(slowMock.close);

		await withEnv({ PLUGIN_DATA: tempDir, MEM0_SERVER_API_KEY: undefined }, async () => {
			const backend = await createBackend({
				mode: "server",
				serverUrl: slowMock.url,
				serverAuthType: "none",
				serverTimeoutMs: 60,
				userId: "alice",
				recallTopK: 5,
				recallThreshold: 0.2,
			});
			await assert.rejects(() => backend.search("slow query"), (err) => {
				return err.name === "TimeoutError" || err.name === "AbortError" || /timeout|aborted/i.test(err.message);
			});
		});
	});

	it("oss Qdrant dimension guard validates dimensions, handles 404 new collections, and sends api-key only when set", async () => {
		const seenHeaders = [];
		const qdrantMock = await startMockServer((req, res) => {
			seenHeaders.push({ url: req.url, apiKey: req.headers["api-key"] });
			res.setHeader("Content-Type", "application/json");
			if (req.url === "/collections/col_384") {
				res.end(
					JSON.stringify({
						result: { config: { params: { vectors: { size: 384 } } }, points_count: 12 },
					}),
				);
				return;
			}
			if (req.url === "/collections/new_col") {
				res.statusCode = 404;
				res.end(JSON.stringify({ status: { error: "Not found" } }));
				return;
			}
			if (req.url === "/collections") {
				res.end(JSON.stringify({ result: { collections: [{ name: "col_384" }] } }));
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
		cleanups.push(qdrantMock.close);

		assert.equal(
			await verifyQdrantDimensions({ qdrantUrl: qdrantMock.url, qdrantCollection: "col_384", qdrantDimensions: 384 }, ""),
			true,
		);
		assert.equal(seenHeaders[0].apiKey, undefined);

		assert.equal(
			await verifyQdrantDimensions(
				{ qdrantUrl: qdrantMock.url, qdrantCollection: "col_384", qdrantDimensions: 1536 },
				"qd-key-123",
			),
			false,
		);
		assert.equal(seenHeaders[1].apiKey, "qd-key-123");

		assert.equal(
			await verifyQdrantDimensions({ qdrantUrl: qdrantMock.url, qdrantCollection: "new_col", qdrantDimensions: 768 }, ""),
			true,
		);

		const mismatchHealth = await checkOssHealth(
			{ qdrantUrl: qdrantMock.url, qdrantCollection: "col_384", qdrantDimensions: 1536 },
			{ qdrantApiKey: "", llmApiKey: "ollama" },
		);
		assert.equal(mismatchHealth.ok, false);
		assert.equal(mismatchHealth.status, "dimension_mismatch");

		const newColHealth = await checkOssHealth(
			{ qdrantUrl: qdrantMock.url, qdrantCollection: "new_col", qdrantDimensions: 768 },
			{ qdrantApiKey: "", llmApiKey: "ollama" },
		);
		assert.equal(newColHealth.ok, true);
		assert.equal(newColHealth.status, "ok");
	});

	it("MCP server stdio exposes 4 tools and executes search/remember/delete/status cleanly", async () => {
		const store = new Map();
		const mock = await startMockServer((req, res, body) => {
			res.setHeader("Content-Type", "application/json");
			if (req.headers.authorization !== "Bearer mcp-secret-val") {
				res.statusCode = 401;
				res.end(JSON.stringify({ detail: "Unauthorized" }));
				return;
			}
			if (req.url === "/configure" && req.method === "GET") {
				res.end(JSON.stringify({ status: "ok" }));
				return;
			}
			if (req.url === "/memories" && req.method === "POST") {
				const id = "mem-101";
				store.set(id, { id, memory: body.messages[0].content, score: 0.95 });
				res.end(JSON.stringify({ results: [store.get(id)] }));
				return;
			}
			if (req.url === "/search" && req.method === "POST") {
				res.end(JSON.stringify({ results: [...store.values()] }));
				return;
			}
			if (req.url === "/memories/mem-101" && req.method === "DELETE") {
				store.delete("mem-101");
				res.end(JSON.stringify({ message: "Deleted" }));
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
		cleanups.push(mock.close);

		const transport = new StdioClientTransport({
			command: process.execPath,
			args: ["--no-deprecation", path.join(PLUGIN_ROOT, "src", "mcp-server.mjs")],
			env: {
				...process.env,
				PLUGIN_DATA: tempDir,
				MEM0_MODE: "server",
				MEM0_SERVER_URL: mock.url,
				MEM0_SERVER_AUTH_TYPE: "bearer",
				MEM0_SERVER_API_KEY: "mcp-secret-val",
				MEM0_USER_ID: "alice",
			},
			cwd: PLUGIN_ROOT,
		});
		const client = new Client({ name: "mcp-test-client", version: "0.1.0" });
		await client.connect(transport);
		cleanups.push(() => client.close());

		const listed = await client.listTools();
		assert.deepEqual(listed.tools.map((t) => t.name).sort(), [
			"mem0_delete",
			"mem0_pause",
			"mem0_remember",
			"mem0_resume",
			"mem0_search",
			"mem0_status",
		]);

		const pauseRes = await client.callTool({
			name: "mem0_pause",
			arguments: { reason: "maintenance" },
		});
		assert.ok(!pauseRes.isError);
		const pauseObj = JSON.parse(pauseRes.content[0].text);
		assert.equal(pauseObj.paused, true);
		assert.equal(pauseObj.reason, "maintenance");

		const pausedStatus = await client.callTool({
			name: "mem0_status",
			arguments: {},
		});
		assert.equal(JSON.parse(pausedStatus.content[0].text).paused.paused, true);

		const resumeRes = await client.callTool({
			name: "mem0_resume",
			arguments: {},
		});
		assert.ok(!resumeRes.isError);
		assert.equal(JSON.parse(resumeRes.content[0].text).paused, false);

		const rem = await client.callTool({
			name: "mem0_remember",
			arguments: { text: "Prefers Vitest or node:test for unit testing." },
		});
		assert.ok(!rem.isError);
		assert.equal(JSON.parse(rem.content[0].text).stored, 1);

		const srch = await client.callTool({
			name: "mem0_search",
			arguments: { query: "unit testing" },
		});
		assert.ok(!srch.isError);
		assert.equal(JSON.parse(srch.content[0].text).results[0].id, "mem-101");

		const statusRes = await client.callTool({
			name: "mem0_status",
			arguments: {},
		});
		assert.ok(!statusRes.isError);
		const statusText = statusRes.content[0].text;
		assert.equal(statusText.includes("mcp-secret-val"), false);
		const statusObj = JSON.parse(statusText);
		assert.equal(statusObj.mode, "server");
		assert.equal(statusObj.backendHealth.ok, true);
		assert.equal(statusObj.config.secrets.serverApiKeySet, true);

		const del = await client.callTool({
			name: "mem0_delete",
			arguments: { id: "mem-101" },
		});
		assert.ok(!del.isError);
		assert.equal(JSON.parse(del.content[0].text).deleted, "mem-101");
	});

	it("PreInvocation and Stop hooks work end-to-end against server backend and respect pause & breaker", async () => {
		let capturedPayload = null;
		let captureResolve;
		const captureDelivered = new Promise((resolve) => {
			captureResolve = resolve;
		});

		const mock = await startMockServer((req, res, body) => {
			res.setHeader("Content-Type", "application/json");
			if (req.url === "/search" && req.method === "POST") {
				res.end(
					JSON.stringify({
						results: [{ id: "m1", memory: "Uses pnpm workspaces in monorepos.", score: 0.9 }],
					}),
				);
				return;
			}
			if (req.url === "/memories" && req.method === "POST") {
				capturedPayload = body;
				res.end(JSON.stringify({ results: [{ id: "m2", memory: "Saved turn." }] }));
				captureResolve(body);
				return;
			}
			res.statusCode = 404;
			res.end("{}");
		});
		cleanups.push(mock.close);

		const transcriptPath = path.join(tempDir, "transcript.jsonl");
		writeFileSync(
			transcriptPath,
			[
				JSON.stringify({
					step_index: 0,
					type: "USER_INPUT",
					source: "USER_EXPLICIT",
					content: "<USER_REQUEST>\nHow do I structure monorepo packages?\n</USER_REQUEST>",
				}),
				JSON.stringify({
					step_index: 1,
					type: "PLANNER_RESPONSE",
					source: "MODEL",
					content: "Use pnpm workspaces with shared tsconfig base settings for monorepos.",
				}),
			].join("\n") + "\n",
		);

		const hookEnv = {
			PLUGIN_DATA: tempDir,
			MEM0_MODE: "server",
			MEM0_SERVER_URL: mock.url,
			MEM0_SERVER_AUTH_TYPE: "none",
			MEM0_USER_ID: "alice",
		};

		// 1. PreInvocation injects memory
		const recall1 = await runHook(
			"src/hook-pre-invocation.mjs",
			{
				conversationId: "conv-1",
				transcriptPath,
				lastUserInput: "How do I structure monorepo packages?",
			},
			hookEnv,
		);
		assert.equal(recall1.code, 0);
		const out1 = JSON.parse(recall1.stdout.trim());
		assert.ok(out1.injectSteps[0].systemMessage.systemMessage.includes("## Mem0 Memory"));
		assert.ok(out1.injectSteps[0].systemMessage.systemMessage.includes("Uses pnpm workspaces"));

		// 2. Same-turn dedup returns {}
		const recall2 = await runHook(
			"src/hook-pre-invocation.mjs",
			{
				conversationId: "conv-1",
				transcriptPath,
				lastUserInput: "How do I structure monorepo packages?",
			},
			hookEnv,
		);
		assert.equal(recall2.code, 0);
		assert.deepEqual(JSON.parse(recall2.stdout.trim()), {});

		// 3. Stop hook queues and spawns capture-worker.mjs delivering POST /memories
		const stopOut = await runHook(
			"src/hook-stop.mjs",
			{
				conversationId: "conv-1",
				transcriptPath,
				terminationReason: "NO_TOOL_CALL",
			},
			hookEnv,
		);
		assert.equal(stopOut.code, 0);
		assert.deepEqual(JSON.parse(stopOut.stdout.trim()), { decision: "allow" });

		await Promise.race([
			captureDelivered,
			new Promise((_, reject) => setTimeout(() => reject(new Error("capture worker timed out")), 5000)),
		]);
		assert.equal(capturedPayload.user_id, "alice");
		assert.equal(capturedPayload.messages.length, 2);

		// 4. Pause skip
		await withEnv({ PLUGIN_DATA: tempDir }, () => setPaused(true, "test pause"));
		const pausedRecall = await runHook(
			"src/hook-pre-invocation.mjs",
			{
				conversationId: "conv-2",
				transcriptPath,
				lastUserInput: "Another question",
			},
			hookEnv,
		);
		assert.deepEqual(JSON.parse(pausedRecall.stdout.trim()), {});
		await withEnv({ PLUGIN_DATA: tempDir }, () => setPaused(false));

		// 5. Breaker skip
		await withEnv({ PLUGIN_DATA: tempDir }, () => {
			recordFailure(new Error("1"));
			recordFailure(new Error("2"));
			recordFailure(new Error("3"));
		});
		const breakerRecall = await runHook(
			"src/hook-pre-invocation.mjs",
			{
				conversationId: "conv-3",
				transcriptPath,
				lastUserInput: "Third question",
			},
			hookEnv,
		);
		assert.deepEqual(JSON.parse(breakerRecall.stdout.trim()), {});
	});
});
