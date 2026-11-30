import { createInterface } from "node:readline/promises";

export function isInteractive(flags = {}) {
	return Boolean(process.stdin.isTTY && process.stdout.isTTY && !flags.yes && !flags.nonInteractive);
}

export async function promptText(question, { defaultValue = "", validate = null } = {}) {
	while (true) {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		let answer;
		try {
			const suffix = defaultValue !== "" ? ` [${defaultValue}]` : "";
			answer = await rl.question(`${question}${suffix}: `);
		} finally {
			rl.close();
		}
		const trimmed = answer.trim();
		const value = trimmed === "" ? String(defaultValue) : trimmed;
		if (validate) {
			const verdict = validate(value);
			if (verdict !== true && verdict !== undefined && verdict !== null) {
				process.stdout.write(`  Invalid input: ${verdict}\n`);
				continue;
			}
		}
		return value;
	}
}

export async function promptConfirm(question, defaultYes = true) {
	const hint = defaultYes ? "[Y/n]" : "[y/N]";
	while (true) {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		let answer;
		try {
			answer = await rl.question(`${question} ${hint}: `);
		} finally {
			rl.close();
		}
		const norm = answer.trim().toLowerCase();
		if (norm === "") return defaultYes;
		if (norm === "y" || norm === "yes") return true;
		if (norm === "n" || norm === "no") return false;
		process.stdout.write("  Please enter y or n.\n");
	}
}

export async function promptSelect(question, options, defaultIndex = 0) {
	const normalized = options.map((opt) =>
		typeof opt === "string" ? { label: opt, value: opt } : opt,
	);
	process.stdout.write(`${question}\n`);
	normalized.forEach((opt, idx) => {
		const hint = opt.hint ? ` — ${opt.hint}` : "";
		process.stdout.write(`  ${idx + 1}) ${opt.label}${hint}\n`);
	});

	while (true) {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		let answer;
		try {
			answer = await rl.question(`Select [${defaultIndex + 1}]: `);
		} finally {
			rl.close();
		}
		const trimmed = answer.trim();
		if (trimmed === "") return normalized[defaultIndex].value;
		const numeric = Number(trimmed);
		if (Number.isInteger(numeric) && numeric >= 1 && numeric <= normalized.length) {
			return normalized[numeric - 1].value;
		}
		const byValue = normalized.find((opt) => opt.value === trimmed);
		if (byValue) return byValue.value;
		process.stdout.write(`  Enter a number from 1 to ${normalized.length}.\n`);
	}
}

function readMaskedLine(promptLabel) {
	return new Promise((resolve) => {
		const stdin = process.stdin;
		const stdout = process.stdout;
		if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
			const rl = createInterface({ input: stdin, output: stdout });
			rl.question(promptLabel)
				.then((val) => {
					rl.close();
					resolve(val.trim());
				})
				.catch(() => {
					rl.close();
					resolve("");
				});
			return;
		}

		stdout.write(promptLabel);
		const wasRaw = Boolean(stdin.isRaw);
		const chars = [];
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");

		const cleanup = () => {
			stdin.removeListener("data", onData);
			try {
				stdin.setRawMode(wasRaw);
			} catch {
				// ignore raw mode restore errors
			}
			stdin.pause();
		};

		const onData = (chunk) => {
			for (let i = 0; i < chunk.length; i += 1) {
				const ch = chunk[i];
				if (ch === "\u0003") {
					stdout.write("\n");
					cleanup();
					process.exit(130);
				}
				if (ch === "\r" || ch === "\n" || ch === "\u0004") {
					stdout.write("\n");
					cleanup();
					resolve(chars.join("").trim());
					return;
				}
				if (ch === "\u007f" || ch === "\b") {
					if (chars.length > 0) {
						chars.pop();
						stdout.write("\b \b");
					}
					continue;
				}
				if (ch === "\u001b") {
					// Skip ANSI escape sequences (e.g. arrow keys).
					break;
				}
				if (ch.charCodeAt(0) >= 32) {
					chars.push(ch);
					stdout.write("*");
				}
			}
		};

		stdin.on("data", onData);
	});
}

export async function promptSecret(
	question,
	{ allowEmpty = true, hint = "", existingValue = "" } = {},
) {
	if (hint) {
		process.stdout.write(`  ${hint}\n`);
	}
	const keepSuffix = existingValue ? " [press Enter to keep existing]" : "";
	while (true) {
		const entered = await readMaskedLine(`${question}${keepSuffix}: `);
		if (entered !== "") return entered;
		if (existingValue) return existingValue;
		if (allowEmpty) return "";
		process.stdout.write("  A value is required.\n");
	}
}
