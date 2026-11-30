import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
	ensureDir,
	getDataDir,
	isBreakerOpen,
	isPaused,
	loadConfig,
	parseTranscript,
	PLUGIN_ROOT,
	readConvState,
	redirectConsoleToStderr,
	sha256,
	truncateSentence,
	writeConvState,
	writeJsonAtomic,
} from "./mem0-core.mjs";

redirectConsoleToStderr();

const ALLOW_OUTPUT = '{"decision":"allow"}\n';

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

function mainSync(payload) {
	const config = loadConfig();
	if (
		!config.captureEnabled ||
		isPaused() ||
		payload?.terminationReason !== "NO_TOOL_CALL" ||
		isBreakerOpen()
	) {
		return;
	}

	const transcriptPath = payload?.transcriptPath;
	if (!transcriptPath) return;

	const { lastUserStepIdx, lastUserText, assistantReply } = parseTranscript(transcriptPath);
	if (lastUserStepIdx < 0 || !lastUserText || !assistantReply) return;

	const turns = [
		{ role: "user", content: truncateSentence(lastUserText, config.captureMaxChars) },
		{ role: "assistant", content: truncateSentence(assistantReply, config.captureMaxChars) },
	];
	const totalChars = turns.reduce((sum, turn) => sum + turn.content.length, 0);
	if (totalChars < config.captureMinChars) return;

	const conversationId = payload.conversationId || "default";
	const turnHash = sha256(JSON.stringify(turns));
	const state = readConvState(conversationId);
	if (state.lastCapturedUserStepIdx === lastUserStepIdx && state.lastCapturedTurnHash === turnHash) {
		return;
	}

	writeConvState(conversationId, {
		...state,
		lastCapturedUserStepIdx: lastUserStepIdx,
		lastCapturedTurnHash: turnHash,
	});

	const queueDir = ensureDir(path.join(getDataDir(), "queue"), 0o700);
	const jobFile = path.join(queueDir, `${randomUUID()}.json`);
	writeJsonAtomic(jobFile, {
		conversationId,
		turns,
		createdAt: Date.now(),
	});

	const workerScript = path.join(PLUGIN_ROOT, "src", "capture-worker.mjs");
	const child = spawn(process.execPath, ["--no-deprecation", workerScript, jobFile], {
		detached: true,
		stdio: "ignore",
		cwd: PLUGIN_ROOT,
		env: process.env,
	});
	child.unref();
}

try {
	const payload = await readStdinJson();
	mainSync(payload);
} catch (error) {
	console.error(`[antigravity-mem0] stop hook skipped: ${error?.message ?? error}`);
} finally {
	process.stdout.write(ALLOW_OUTPUT);
}
