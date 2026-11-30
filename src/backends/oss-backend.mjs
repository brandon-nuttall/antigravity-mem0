import path from "node:path";
import {
	ensureDir,
	entityOptions,
	expandHome,
	getDataDir,
	resolveSecrets,
	scopeFilter,
	writeMetadata,
} from "../mem0-core.mjs";

function trimBaseUrl(rawUrl) {
	return String(rawUrl || "").replace(/\/+$/, "");
}

function qdrantHeaders(qdrantApiKey) {
	return qdrantApiKey ? { "api-key": qdrantApiKey } : {};
}

export async function listQdrantCollections(qdrantUrl, qdrantApiKey = "", timeoutMs = 2000) {
	const base = trimBaseUrl(qdrantUrl);
	if (!base) {
		return {
			reachable: false,
			statusCode: null,
			authError: false,
			collections: [],
			error: "qdrantUrl is empty",
		};
	}

	try {
		const response = await fetch(`${base}/collections`, {
			headers: qdrantHeaders(qdrantApiKey),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.status === 401 || response.status === 403) {
			return {
				reachable: true,
				statusCode: response.status,
				authError: true,
				collections: [],
				error: `Qdrant rejected credentials (HTTP ${response.status})`,
			};
		}
		if (!response.ok) {
			return {
				reachable: true,
				statusCode: response.status,
				authError: false,
				collections: [],
				error: `Qdrant returned HTTP ${response.status}`,
			};
		}
		const body = await response.json();
		const list = Array.isArray(body?.result?.collections) ? body.result.collections : [];
		const collections = list
			.map((entry) => entry?.name)
			.filter((name) => typeof name === "string" && name.length > 0);
		return {
			reachable: true,
			statusCode: response.status,
			authError: false,
			collections,
		};
	} catch (error) {
		return {
			reachable: false,
			statusCode: null,
			authError: false,
			collections: [],
			error: error?.message ?? String(error),
		};
	}
}

export async function probeQdrantCollection(qdrantUrl, collection, qdrantApiKey = "", timeoutMs = 2000) {
	const base = trimBaseUrl(qdrantUrl);
	if (!base || !collection) {
		return {
			reachable: false,
			exists: false,
			statusCode: null,
			authError: false,
			storedDimensions: null,
			pointsCount: null,
			error: "qdrantUrl and qdrantCollection are required",
		};
	}

	const url = `${base}/collections/${encodeURIComponent(collection)}`;
	try {
		const response = await fetch(url, {
			headers: qdrantHeaders(qdrantApiKey),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.status === 401 || response.status === 403) {
			return {
				reachable: true,
				exists: false,
				statusCode: response.status,
				authError: true,
				storedDimensions: null,
				pointsCount: null,
				error: `Qdrant rejected credentials (HTTP ${response.status})`,
			};
		}
		if (response.status === 404) {
			return {
				reachable: true,
				exists: false,
				statusCode: 404,
				authError: false,
				storedDimensions: null,
				pointsCount: null,
			};
		}
		if (!response.ok) {
			return {
				reachable: true,
				exists: false,
				statusCode: response.status,
				authError: false,
				storedDimensions: null,
				pointsCount: null,
				error: `Qdrant returned HTTP ${response.status}`,
			};
		}
		const body = await response.json();
		const vectors = body?.result?.config?.params?.vectors;
		const storedDimensions = vectors?.size ?? vectors?.[""]?.size ?? null;
		const pointsCount = body?.result?.points_count ?? body?.result?.vectors_count ?? null;
		return {
			reachable: true,
			exists: true,
			statusCode: response.status,
			authError: false,
			storedDimensions,
			pointsCount,
		};
	} catch (error) {
		return {
			reachable: false,
			exists: false,
			statusCode: null,
			authError: false,
			storedDimensions: null,
			pointsCount: null,
			error: error?.message ?? String(error),
		};
	}
}

export async function verifyQdrantDimensions(config, qdrantApiKey = "") {
	const probe = await probeQdrantCollection(config.qdrantUrl, config.qdrantCollection, qdrantApiKey, 2000);
	if (!probe.reachable) {
		console.error(`[antigravity-mem0] collection size check skipped: ${probe.error}`);
		return true;
	}
	if (probe.exists && probe.storedDimensions != null && probe.storedDimensions !== config.qdrantDimensions) {
		console.error(
			`[antigravity-mem0] memory disabled: collection ${config.qdrantCollection} stores ${probe.storedDimensions}-dim vectors, qdrantDimensions is ${config.qdrantDimensions}`,
		);
		return false;
	}
	if (!probe.exists && probe.statusCode && probe.statusCode !== 404) {
		console.error(`[antigravity-mem0] collection metadata check HTTP ${probe.statusCode}; continuing`);
	}
	return true;
}

export async function checkOssHealth(config, resolvedSecrets = null) {
	const secrets = resolvedSecrets ?? resolveSecrets(config);
	const probe = await probeQdrantCollection(
		config.qdrantUrl,
		config.qdrantCollection,
		secrets.qdrantApiKey,
		2500,
	);

	if (probe.authError) {
		return {
			ok: false,
			status: "auth_error",
			statusCode: probe.statusCode,
			message: `Qdrant authentication rejected (HTTP ${probe.statusCode})`,
			details: {
				qdrantReachable: true,
				collectionExists: false,
				configuredDimensions: config.qdrantDimensions,
			},
		};
	}

	if (!probe.reachable) {
		return {
			ok: false,
			status: "unreachable",
			message: `Qdrant unreachable at ${config.qdrantUrl}: ${probe.error}`,
			details: {
				qdrantReachable: false,
				collectionExists: false,
				configuredDimensions: config.qdrantDimensions,
			},
		};
	}

	if (!probe.exists && probe.statusCode === 404) {
		const rootCheck = await listQdrantCollections(config.qdrantUrl, secrets.qdrantApiKey, 2500);
		if (rootCheck.authError) {
			return {
				ok: false,
				status: "auth_error",
				statusCode: rootCheck.statusCode,
				message: `Qdrant authentication rejected (HTTP ${rootCheck.statusCode})`,
				details: {
					qdrantReachable: true,
					collectionExists: false,
					configuredDimensions: config.qdrantDimensions,
				},
			};
		}
		if (!rootCheck.reachable) {
			return {
				ok: false,
				status: "unreachable",
				message: `Qdrant unreachable at ${config.qdrantUrl}: ${rootCheck.error}`,
				details: {
					qdrantReachable: false,
					collectionExists: false,
					configuredDimensions: config.qdrantDimensions,
				},
			};
		}
		if (rootCheck.statusCode && rootCheck.statusCode >= 400) {
			return {
				ok: false,
				status: "error",
				statusCode: rootCheck.statusCode,
				message: `Qdrant returned HTTP ${rootCheck.statusCode} on /collections`,
				details: {
					qdrantReachable: true,
					collectionExists: false,
					configuredDimensions: config.qdrantDimensions,
				},
			};
		}
	} else if (!probe.exists && probe.statusCode && probe.statusCode >= 400) {
		return {
			ok: false,
			status: "error",
			statusCode: probe.statusCode,
			message: `Qdrant returned HTTP ${probe.statusCode} for collection ${config.qdrantCollection}`,
			details: {
				qdrantReachable: true,
				collectionExists: false,
				configuredDimensions: config.qdrantDimensions,
			},
		};
	}

	if (probe.exists && probe.storedDimensions != null && probe.storedDimensions !== config.qdrantDimensions) {
		return {
			ok: false,
			status: "dimension_mismatch",
			message: `Collection "${config.qdrantCollection}" stores ${probe.storedDimensions}-dim vectors, but qdrantDimensions is ${config.qdrantDimensions}`,
			details: {
				qdrantReachable: true,
				collectionExists: true,
				storedDimensions: probe.storedDimensions,
				configuredDimensions: config.qdrantDimensions,
				pointsCount: probe.pointsCount,
			},
		};
	}

	if (!secrets.llmApiKey) {
		return {
			ok: false,
			status: "missing_secret",
			message:
				'Missing LLM/embedder API key (set MEM0_LLM_API_KEY, OPENAI_API_KEY, or $PLUGIN_DATA/secrets.json; local gateways like Ollama accept a placeholder such as "ollama").',
			details: {
				qdrantReachable: true,
				collectionExists: probe.exists,
				storedDimensions: probe.storedDimensions,
				configuredDimensions: config.qdrantDimensions,
				pointsCount: probe.pointsCount,
				llmApiKeySet: false,
			},
		};
	}

	return {
		ok: true,
		status: "ok",
		message: probe.exists
			? `Qdrant collection "${config.qdrantCollection}" ready (${probe.storedDimensions ?? config.qdrantDimensions} dims, ${probe.pointsCount ?? 0} points)`
			: `Qdrant reachable; collection "${config.qdrantCollection}" will be created with ${config.qdrantDimensions} dims on first write`,
		details: {
			qdrantReachable: true,
			collectionExists: probe.exists,
			storedDimensions: probe.storedDimensions,
			configuredDimensions: config.qdrantDimensions,
			pointsCount: probe.pointsCount,
			llmApiKeySet: true,
		},
	};
}

export function buildQdrantClientOptions(config, qdrantApiKey = "") {
	return {
		url: config.qdrantUrl,
		...(qdrantApiKey ? { apiKey: qdrantApiKey } : {}),
		checkCompatibility: false,
	};
}

export async function createOssMemoryEngine(config, { readOnly = false } = {}) {
	process.env.MEM0_TELEMETRY = config.telemetry ? "true" : "false";

	const { qdrantApiKey, llmApiKey } = resolveSecrets(config);
	if (!llmApiKey) {
		console.error(
			'[antigravity-mem0] missing LLM/embedder API key: set MEM0_LLM_API_KEY, OPENAI_API_KEY, $PLUGIN_DATA/secrets.json, or fallbackSecretsFile (local gateways like Ollama accept a placeholder such as "ollama")',
		);
		return null;
	}

	const dimsOk = await verifyQdrantDimensions(config, qdrantApiKey);
	if (!dimsOk) return null;

	const historyDbPath = readOnly
		? ":memory:"
		: expandHome(config.historyDbPath || path.join(getDataDir(), "mem0-history.db"));

	if (historyDbPath !== ":memory:") {
		ensureDir(path.dirname(historyDbPath), 0o700);
	}

	const [{ Memory }, { QdrantClient }] = await Promise.all([
		import("mem0ai/oss"),
		import("@qdrant/js-client-rest"),
	]);
	const qdrantClient = new QdrantClient(buildQdrantClientOptions(config, qdrantApiKey));
	const instance = new Memory({
		version: "v1.1",
		embedder: {
			provider: "openai",
			config: {
				model: config.embedModel,
				apiKey: llmApiKey,
				baseURL: config.llmBaseUrl,
				embeddingDims: config.qdrantDimensions,
			},
		},
		llm: {
			provider: "openai",
			config: {
				model: config.extractModel,
				apiKey: llmApiKey,
				baseURL: config.llmBaseUrl,
			},
		},
		vectorStore: {
			provider: "qdrant",
			config: {
				collectionName: config.qdrantCollection,
				url: config.qdrantUrl,
				...(qdrantApiKey ? { apiKey: qdrantApiKey } : {}),
				client: qdrantClient,
				embeddingModelDims: config.qdrantDimensions,
				onDisk: true,
			},
		},
		historyStore: {
			provider: "sqlite",
			config: { historyDbPath },
		},
		historyDbPath,
	});

	if (!readOnly) {
		try {
			const sqlite = instance?.db?.db;
			if (sqlite && typeof sqlite.pragma === "function") {
				sqlite.pragma("journal_mode = WAL");
				sqlite.pragma("busy_timeout = 10000");
			} else if (sqlite && typeof sqlite.exec === "function") {
				sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;");
			}
		} catch (error) {
			console.error(`[antigravity-mem0] SQLite PRAGMA setup skipped: ${error?.message ?? error}`);
		}
	}

	return instance;
}

export async function createOssBackend(config, { readOnly = false } = {}) {
	const instance = await createOssMemoryEngine(config, { readOnly });
	if (!instance) return null;

	return {
		mode: "oss",
		async search(query, { topK, threshold, filters } = {}) {
			const found = await instance.search(query, {
				topK: topK ?? config.recallTopK,
				threshold: threshold ?? config.recallThreshold,
				filters: filters ?? scopeFilter(config),
			});
			const results = Array.isArray(found) ? found : (found?.results ?? []);
			return { results };
		},
		async add(messages, { userId, agentId, metadata } = {}) {
			const resolvedEntity = {
				...entityOptions(config),
				...(userId !== undefined ? { userId } : {}),
			};
			if (agentId !== undefined) {
				if (agentId) resolvedEntity.agentId = agentId;
				else delete resolvedEntity.agentId;
			}
			const added = await instance.add(messages, {
				...resolvedEntity,
				metadata: metadata ?? writeMetadata(config),
			});
			const results = Array.isArray(added) ? added : (added?.results ?? []);
			return { results };
		},
		async delete(id) {
			if (typeof id !== "string" || !id.trim()) {
				throw new Error("delete(id) requires a non-empty string memory ID");
			}
			const targetId = id.trim();
			const result = await instance.delete(targetId);
			return {
				deleted: targetId,
				message: result?.message ?? "Memory deleted successfully!",
			};
		},
		async healthCheck() {
			return checkOssHealth(config);
		},
		async close() {
			try {
				instance?.db?.db?.close?.();
			} catch {
				// Ignore SQLite close errors during shutdown.
			}
		},
	};
}
