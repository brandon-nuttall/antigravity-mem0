import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import path from "node:path";
import {
	ensureDir,
	entityOptions,
	getDataDir,
	isBreakerOpen,
	isPaused,
	loadConfig,
	recordFailure,
	recordSuccess,
	redirectConsoleToStderr,
	writeMetadata,
} from "./mem0-core.mjs";

redirectConsoleToStderr();

const STALE_QUEUE_MS = 60 * 60_000;
const STALE_LOCK_MS = 120_000;

function safeId(id) {
	const cleaned = String(id ?? "").replace(/[^a-zA-Z0-9._-]/g, "_");
	return cleaned || "default";
}

function sweepStaleQueueFiles(queueDir) {
	try {
		const cutoff = Date.now() - STALE_QUEUE_MS;
		for (const entry of readdirSync(queueDir)) {
			if (!entry.endsWith(".json")) continue;
			const full = path.join(queueDir, entry);
			try {
				if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
			} catch {
				// ignore race
			}
		}
	} catch {
		// ignore
	}
}

function acquireLock(lockFile) {
	const tryCreate = () => {
		const fd = openSync(lockFile, "wx", 0o600);
		try {
			writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
		} finally {
			closeSync(fd);
		}
		return true;
	};

	try {
		return tryCreate();
	} catch (error) {
		if (error?.code !== "EEXIST") return false;
		try {
			const st = statSync(lockFile);
			if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
				unlinkSync(lockFile);
				return tryCreate();
			}
		} catch {
			// lock vanished or raced
		}
		return false;
	}
}

async function main() {
	const jobFile = process.argv[2];
	if (!jobFile || !existsSync(jobFile)) return;

	let job;
	try {
		job = JSON.parse(readFileSync(jobFile, "utf8"));
	} finally {
		try {
			unlinkSync(jobFile);
		} catch {
			// ignore
		}
	}

	const dataDir = getDataDir();
	sweepStaleQueueFiles(path.join(dataDir, "queue"));

	if (!job || !Array.isArray(job.turns) || job.turns.length === 0) return;

	const config = loadConfig();
	if (!config.captureEnabled || isPaused() || isBreakerOpen()) return;

	const locksDir = ensureDir(path.join(dataDir, "locks"), 0o700);
	const lockFile = path.join(locksDir, `${safeId(job.conversationId)}.lock`);
	if (!acquireLock(lockFile)) {
		console.error(`[antigravity-mem0] capture skipped: worker already active for ${job.conversationId}`);
		return;
	}

	let backend = null;
	try {
		const { createBackend } = await import("./backends/index.mjs");
		backend = await createBackend(config, { readOnly: false });
		if (!backend) return;

		await backend.add(job.turns, {
			...entityOptions(config),
			metadata: writeMetadata(config),
		});
		recordSuccess();
	} catch (error) {
		recordFailure(error);
		console.error(`[antigravity-mem0] capture worker failed: ${error?.message ?? error}`);
	} finally {
		try {
			await backend?.close?.();
		} catch {
			// ignore
		}
		try {
			unlinkSync(lockFile);
		} catch {
			// ignore
		}
	}
}

await main();
