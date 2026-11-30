import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
const STALE_LOCK_MS = 300_000;

export function isProcessAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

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

export function acquireLock(
	lockFile,
	{ staleLockMs = STALE_LOCK_MS, isAlive = isProcessAlive } = {},
) {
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
			let lockPid = null;
			try {
				const raw = readFileSync(lockFile, "utf8");
				const parsed = JSON.parse(raw);
				if (Number.isInteger(parsed?.pid) && parsed.pid > 0) {
					lockPid = parsed.pid;
				}
			} catch {
				// Corrupt or partially written lockfile; fall back to mtime check below.
			}

			if (lockPid !== null) {
				if (isAlive(lockPid)) return false;
				unlinkSync(lockFile);
				return tryCreate();
			}

			const st = statSync(lockFile);
			if (Date.now() - st.mtimeMs > staleLockMs) {
				unlinkSync(lockFile);
				return tryCreate();
			}
		} catch {
			// lock vanished or raced
		}
		return false;
	}
}

export function releaseLock(lockFile, ownerPid = process.pid) {
	try {
		if (!existsSync(lockFile)) return;
		try {
			const parsed = JSON.parse(readFileSync(lockFile, "utf8"));
			if (Number.isInteger(parsed?.pid) && parsed.pid > 0 && parsed.pid !== ownerPid) {
				return;
			}
		} catch {
			// Unparseable lockfile owned by no valid PID can be cleaned up on exit.
		}
		unlinkSync(lockFile);
	} catch {
		// ignore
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
		releaseLock(lockFile, process.pid);
	}
}

function isMainModule() {
	if (!process.argv[1]) return false;
	try {
		return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
	} catch {
		return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
	}
}

if (isMainModule()) {
	await main();
}
