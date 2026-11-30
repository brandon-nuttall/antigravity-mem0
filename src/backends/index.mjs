export {
	checkOssHealth,
	createOssBackend,
	createOssMemoryEngine,
	listQdrantCollections,
	probeQdrantCollection,
	verifyQdrantDimensions,
} from "./oss-backend.mjs";
export { buildAuthHeaders, checkServerHealth, createServerBackend } from "./server-backend.mjs";

export async function createBackend(config, { readOnly = false } = {}) {
	if (config?.mode === "server") {
		const { createServerBackend } = await import("./server-backend.mjs");
		return createServerBackend(config, { readOnly });
	}
	const { createOssBackend } = await import("./oss-backend.mjs");
	return createOssBackend(config, { readOnly });
}

export async function checkBackendHealth(config, resolvedSecrets = null) {
	if (config?.mode === "server") {
		const { checkServerHealth } = await import("./server-backend.mjs");
		return checkServerHealth(config, resolvedSecrets);
	}
	const { checkOssHealth } = await import("./oss-backend.mjs");
	return checkOssHealth(config, resolvedSecrets);
}
