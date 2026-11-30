import {
	createMemoryEngine,
	extractUserText,
	isBreakerOpen,
	loadConfig,
	parseTranscript,
	readConvState,
	recordFailure,
	recordSuccess,
	redirectConsoleToStderr,
	renderMemories,
	scopeFilter,
	sha256,
	withTimeout,
	writeConvState,
} from "./mem0-core.mjs";

redirectConsoleToStderr();

async function readStdinJson() {
	let raw = "";
	for await (const chunk of process.stdin) {
		raw += chunk;
	}
	if (!raw.trim()) return {};
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

function outputJson(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function main() {
	const config = loadConfig();
	if (!config.recallEnabled || isBreakerOpen()) {
		outputJson({});
		return;
	}

	const payload = await readStdinJson();
	const conversationId = payload.conversationId || "default";
	const transcript = parseTranscript(payload.transcriptPath);

	const query = extractUserText(payload.lastUserInput) || transcript.lastUserText;
	if (!query || query.length < 3) {
		outputJson({});
		return;
	}

	if (transcript.hasMemoryAfterLastUser) {
		outputJson({});
		return;
	}

	const userStepIdx = transcript.lastUserStepIdx;
	const queryHash = sha256(query);
	const state = readConvState(conversationId);

	if (
		state.lastRecalledQueryHash === queryHash &&
		(state.lastRecalledUserStepIdx === userStepIdx ||
			(state.lastRecalledUserStepIdx === -1 && userStepIdx === 0))
	) {
		outputJson({});
		return;
	}

	// Record recall attempt before querying so timeouts/empty hits do not repeat within the same turn.
	writeConvState(conversationId, {
		...state,
		lastRecalledUserStepIdx: userStepIdx,
		lastRecalledQueryHash: queryHash,
	});

	let backendUnavailable = false;
	try {
		const found = await withTimeout(
			(async () => {
				const store = await createMemoryEngine(config, { readOnly: true });
				if (!store) {
					backendUnavailable = true;
					return null;
				}
				return store.search(query, {
					topK: config.recallTopK,
					threshold: config.recallThreshold,
					filters: scopeFilter(config),
				});
			})(),
			config.recallTimeoutMs,
		);

		if (backendUnavailable || !found) {
			outputJson({});
			return;
		}

		recordSuccess();
		const items = found?.results ?? [];
		if (items.length === 0) {
			outputJson({});
			return;
		}

		const rendered = renderMemories(items, config.recallMaxChars);
		if (!rendered) {
			outputJson({});
			return;
		}

		outputJson({
			injectSteps: [
				{
					systemMessage: {
						systemMessage: rendered,
					},
				},
			],
		});
	} catch (error) {
		recordFailure(error);
		console.error(`[antigravity-mem0] recall skipped: ${error?.message ?? error}`);
		outputJson({});
	}
}

await main();
