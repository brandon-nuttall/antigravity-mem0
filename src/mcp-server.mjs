import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
	entityOptions,
	getBreakerState,
	getPackageVersion,
	getPauseState,
	loadConfig,
	redactConfig,
	redirectConsoleToStderr,
	resolveSecretsWithSources,
	scopeFilter,
	setPaused,
	writeMetadata,
} from "./mem0-core.mjs";

redirectConsoleToStderr();

const VERSION = getPackageVersion();
const config = loadConfig();
let cachedBackend = null;
let backendInitPromise = null;
let permanentlyDisabled = false;

async function getBackend() {
	if (cachedBackend) return cachedBackend;
	if (permanentlyDisabled) return null;
	if (!backendInitPromise) {
		backendInitPromise = (async () => {
			const { createBackend } = await import("./backends/index.mjs");
			return createBackend(config, { readOnly: false });
		})()
			.then((instance) => {
				if (!instance) {
					permanentlyDisabled = true;
					return null;
				}
				cachedBackend = instance;
				return cachedBackend;
			})
			.catch((error) => {
				backendInitPromise = null;
				console.error(`[antigravity-mem0] MCP backend initialization failed: ${error?.message ?? error}`);
				throw error;
			});
	}
	return backendInitPromise;
}

function jsonResponse(payload, isError = false) {
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
		...(isError ? { isError: true } : {}),
	};
}

const server = new McpServer({
	name: "antigravity-mem0",
	version: VERSION,
});

server.registerTool(
	"mem0_search",
	{
		description:
			"Search the shared long-term memory store for facts about the user, preferences, environment, or past work.",
		inputSchema: {
			query: z.string().min(1).describe("What to look for, phrased as the memory you expect to find."),
			topK: z
				.number()
				.int()
				.min(1)
				.max(50)
				.optional()
				.describe("Maximum results to return (1-50). Defaults to configured recallTopK."),
			threshold: z
				.number()
				.min(0)
				.max(1)
				.optional()
				.describe("Minimum similarity threshold (0-1). Defaults to configured recallThreshold."),
		},
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
		},
	},
	async ({ query, topK, threshold }) => {
		try {
			const store = await getBackend();
			if (!store) {
				return jsonResponse({ error: "memory backend unavailable" }, true);
			}
			const found = await store.search(query, {
				topK: topK ?? config.recallTopK,
				threshold: threshold ?? config.recallThreshold,
				filters: scopeFilter(config),
			});
			const results = (found?.results ?? []).map((item) => ({
				id: item.id,
				memory: item.memory,
				score: item.score,
				...(item.created_at || item.createdAt
					? { created: item.created_at ?? item.createdAt }
					: {}),
			}));
			return jsonResponse({ results });
		} catch (error) {
			return jsonResponse(
				{ error: `mem0_search failed: ${error?.message ?? String(error)}` },
				true,
			);
		}
	},
);

server.registerTool(
	"mem0_remember",
	{
		description:
			"Store one durable fact in the shared long-term memory store (for example a preference, standing constraint, or architectural fact). Never store secrets or transient task state.",
		inputSchema: {
			text: z
				.string()
				.min(1)
				.describe("The fact, stated concisely in one or two sentences and self-contained out of context."),
		},
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
		},
	},
	async ({ text }) => {
		const trimmed = text.trim();
		if (!trimmed) {
			return jsonResponse({ error: "text must not be empty" }, true);
		}
		try {
			const store = await getBackend();
			if (!store) {
				return jsonResponse({ error: "memory backend unavailable" }, true);
			}
			const added = await store.add([{ role: "user", content: trimmed }], {
				...entityOptions(config),
				metadata: writeMetadata(config),
			});
			const results = added?.results ?? [];
			return jsonResponse({ stored: results.length, results });
		} catch (error) {
			return jsonResponse(
				{ error: `mem0_remember failed: ${error?.message ?? String(error)}` },
				true,
			);
		}
	},
);

server.registerTool(
	"mem0_delete",
	{
		description:
			"Delete a single outdated or incorrect memory from the shared store by its exact memory ID (find the ID via mem0_search first).",
		inputSchema: {
			id: z.string().min(1).describe("Exact memory ID returned by mem0_search or mem0_remember."),
		},
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
		},
	},
	async ({ id }) => {
		const targetId = id.trim();
		if (!targetId) {
			return jsonResponse({ error: "id must be a non-empty string" }, true);
		}
		try {
			const store = await getBackend();
			if (!store) {
				return jsonResponse({ error: "memory backend unavailable" }, true);
			}
			const result = await store.delete(targetId);
			return jsonResponse({
				deleted: targetId,
				message: result?.message ?? "Memory deleted successfully!",
			});
		} catch (error) {
			return jsonResponse(
				{ error: `mem0_delete failed: ${error?.message ?? String(error)}` },
				true,
			);
		}
	},
);

server.registerTool(
	"mem0_status",
	{
		description:
			"Check active antigravity-mem0 configuration (redacted), automatic hook pause/circuit-breaker status, and live backend health.",
		inputSchema: {},
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
		},
	},
	async () => {
		try {
			const liveConfig = loadConfig();
			const resolved = resolveSecretsWithSources(liveConfig);
			const paused = getPauseState();
			const breaker = getBreakerState();
			const { checkBackendHealth } = await import("./backends/index.mjs");
			const backendHealth = await checkBackendHealth(liveConfig, resolved.secrets);

			return jsonResponse({
				mode: liveConfig.mode,
				version: VERSION,
				userId: liveConfig.userId,
				agentId: liveConfig.agentId,
				paused,
				breaker,
				recallEnabled: liveConfig.recallEnabled,
				captureEnabled: liveConfig.captureEnabled,
				config: redactConfig(liveConfig, resolved),
				backendHealth,
			});
		} catch (error) {
			return jsonResponse(
				{ error: `mem0_status failed: ${error?.message ?? String(error)}` },
				true,
			);
		}
	},
);

server.registerTool(
	"mem0_pause",
	{
		description:
			"Pause automatic PreInvocation recall and Stop background capture hooks on this machine while keeping existing memories intact and searchable.",
		inputSchema: {
			reason: z
				.string()
				.optional()
				.describe("Optional reason recorded in pause state."),
		},
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
		},
	},
	async ({ reason }) => {
		try {
			const state = setPaused(true, reason ?? "");
			return jsonResponse(state);
		} catch (error) {
			return jsonResponse(
				{ error: `mem0_pause failed: ${error?.message ?? String(error)}` },
				true,
			);
		}
	},
);

server.registerTool(
	"mem0_resume",
	{
		description:
			"Resume automatic PreInvocation recall and Stop background capture hooks on this machine.",
		inputSchema: {},
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
		},
	},
	async () => {
		try {
			const state = setPaused(false, "");
			return jsonResponse(state);
		} catch (error) {
			return jsonResponse(
				{ error: `mem0_resume failed: ${error?.message ?? String(error)}` },
				true,
			);
		}
	},
);

async function shutdown() {
	try {
		await cachedBackend?.close?.();
	} catch {
		// ignore close errors during process exit
	}
	process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
