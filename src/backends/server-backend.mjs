import { resolveSecrets, scopeFilter, writeMetadata } from "../mem0-core.mjs";

function parseBaseUrl(rawUrl) {
	if (typeof rawUrl !== "string" || !rawUrl.trim()) {
		return { ok: false, error: "serverUrl is empty" };
	}
	try {
		const parsed = new URL(rawUrl.trim());
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return { ok: false, error: `unsupported serverUrl protocol "${parsed.protocol}"` };
		}
		return { ok: true, baseUrl: rawUrl.trim().replace(/\/+$/, "") };
	} catch {
		return { ok: false, error: `invalid serverUrl "${rawUrl}"` };
	}
}

export function buildAuthHeaders(authType, apiKey) {
	if (!apiKey) return {};
	if (authType === "api-key") {
		return { "X-API-Key": apiKey };
	}
	if (authType === "bearer") {
		return { Authorization: `Bearer ${apiKey}` };
	}
	return {};
}

function effectiveTimeoutMs(config) {
	const raw = Number(config?.serverTimeoutMs);
	return Number.isFinite(raw) && raw > 0 ? raw : 5000;
}

async function parseJsonBody(response) {
	const text = await response.text().catch(() => "");
	if (!text.trim()) return null;
	try {
		return JSON.parse(text);
	} catch {
		return { rawText: text };
	}
}

function buildHttpError(response, body, context) {
	const detail =
		(body && typeof body === "object" && (body.detail || body.error || body.message || body.rawText)) ||
		response.statusText ||
		`HTTP ${response.status}`;
	const error = new Error(`${context} failed (HTTP ${response.status}): ${detail}`);
	error.status = response.status;
	if (response.status === 401 || response.status === 403) {
		error.code = "AUTH_ERROR";
	}
	return error;
}

export async function checkServerHealth(config, resolvedSecrets = null) {
	const urlCheck = parseBaseUrl(config?.serverUrl);
	if (!urlCheck.ok) {
		return {
			ok: false,
			status: "invalid_config",
			message: urlCheck.error,
			details: { authType: config?.serverAuthType ?? "none" },
		};
	}

	const authType = config?.serverAuthType ?? "none";
	const secrets = resolvedSecrets ?? resolveSecrets(config);
	const serverApiKey = secrets?.serverApiKey || "";

	if (authType !== "none" && !serverApiKey) {
		return {
			ok: false,
			status: "missing_secret",
			message: `Missing server API key for serverAuthType="${authType}" (set MEM0_SERVER_API_KEY or $PLUGIN_DATA/secrets.json).`,
			details: { authType, serverApiKeySet: false },
		};
	}

	const base = urlCheck.baseUrl;
	const headers = buildAuthHeaders(authType, serverApiKey);
	const timeoutMs = effectiveTimeoutMs(config);

	try {
		const res = await fetch(`${base}/configure`, {
			method: "GET",
			headers,
			signal: AbortSignal.timeout(timeoutMs),
		});

		if (res.ok) {
			return {
				ok: true,
				status: "ok",
				statusCode: res.status,
				endpoint: "/configure",
				message: "Mem0 server reachable and authenticated",
				details: { authType },
			};
		}

		if (res.status === 401 || res.status === 403) {
			return {
				ok: false,
				status: "auth_error",
				statusCode: res.status,
				endpoint: "/configure",
				message: `Mem0 server rejected credentials (HTTP ${res.status})`,
				details: { authType },
			};
		}

		if (res.status === 404 || res.status === 405) {
			const userId = encodeURIComponent(config?.userId || "default");
			const fallbackRes = await fetch(`${base}/memories?user_id=${userId}&top_k=1`, {
				method: "GET",
				headers,
				signal: AbortSignal.timeout(timeoutMs),
			});

			if (fallbackRes.ok) {
				return {
					ok: true,
					status: "ok",
					statusCode: fallbackRes.status,
					endpoint: "/memories",
					message: "Mem0 server reachable and authenticated",
					details: { authType },
				};
			}

			if (fallbackRes.status === 401 || fallbackRes.status === 403) {
				return {
					ok: false,
					status: "auth_error",
					statusCode: fallbackRes.status,
					endpoint: "/memories",
					message: `Mem0 server rejected credentials (HTTP ${fallbackRes.status})`,
					details: { authType },
				};
			}

			return {
				ok: false,
				status: "error",
				statusCode: fallbackRes.status,
				endpoint: "/memories",
				message: `Mem0 server returned HTTP ${fallbackRes.status} on /memories`,
				details: { authType },
			};
		}

		return {
			ok: false,
			status: "error",
			statusCode: res.status,
			endpoint: "/configure",
			message: `Mem0 server returned HTTP ${res.status} on /configure`,
			details: { authType },
		};
	} catch (error) {
		return {
			ok: false,
			status: "unreachable",
			message: `Mem0 server unreachable at ${base}: ${error?.message ?? String(error)}`,
			details: { authType },
		};
	}
}

export async function createServerBackend(config, _opts = {}) {
	const urlCheck = parseBaseUrl(config?.serverUrl);
	if (!urlCheck.ok) {
		console.error(`[antigravity-mem0] server backend disabled: ${urlCheck.error}`);
		return null;
	}

	const authType = config?.serverAuthType ?? "none";
	const { serverApiKey } = resolveSecrets(config);
	if (authType !== "none" && !serverApiKey) {
		console.error(
			`[antigravity-mem0] missing MEM0_SERVER_API_KEY (or $PLUGIN_DATA/secrets.json serverApiKey) for serverAuthType="${authType}"`,
		);
		return null;
	}

	const base = urlCheck.baseUrl;
	const timeoutMs = effectiveTimeoutMs(config);
	const authHeaders = buildAuthHeaders(authType, serverApiKey);

	return {
		mode: "server",
		async search(query, { topK, threshold, filters } = {}) {
			const resolvedThreshold = threshold !== undefined ? threshold : config.recallThreshold;
			const payload = {
				query,
				filters: filters ?? scopeFilter(config),
				top_k: topK ?? config.recallTopK,
				...(resolvedThreshold !== undefined ? { threshold: resolvedThreshold } : {}),
			};
			const response = await fetch(`${base}/search`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...authHeaders,
				},
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(timeoutMs),
			});
			const body = await parseJsonBody(response);
			if (!response.ok) {
				throw buildHttpError(response, body, "Mem0 server search");
			}
			const results = Array.isArray(body) ? body : (Array.isArray(body?.results) ? body.results : []);
			return { results };
		},
		async add(messages, { userId, agentId, metadata } = {}) {
			const effectiveAgentId = agentId !== undefined ? agentId : config.agentId;
			const payload = {
				messages,
				user_id: userId ?? config.userId,
				...(effectiveAgentId ? { agent_id: effectiveAgentId } : {}),
				metadata: metadata ?? writeMetadata(config),
			};
			const response = await fetch(`${base}/memories`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...authHeaders,
				},
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(timeoutMs),
			});
			const body = await parseJsonBody(response);
			if (!response.ok) {
				throw buildHttpError(response, body, "Mem0 server add");
			}
			const results = Array.isArray(body)
				? body
				: Array.isArray(body?.results)
					? body.results
					: body && typeof body === "object" && body.id
						? [body]
						: [];
			return { results };
		},
		async delete(id) {
			if (typeof id !== "string" || !id.trim()) {
				throw new Error("delete(id) requires a non-empty string memory ID");
			}
			const targetId = id.trim();
			const response = await fetch(`${base}/memories/${encodeURIComponent(targetId)}`, {
				method: "DELETE",
				headers: authHeaders,
				signal: AbortSignal.timeout(timeoutMs),
			});
			const body = await parseJsonBody(response);
			if (!response.ok) {
				throw buildHttpError(response, body, "Mem0 server delete");
			}
			return {
				deleted: targetId,
				message: body?.message ?? "Memory deleted successfully!",
			};
		},
		async healthCheck() {
			return checkServerHealth(config);
		},
		async close() {
			// Stateless HTTP client; nothing to close.
		},
	};
}
