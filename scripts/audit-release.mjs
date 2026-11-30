import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const ALLOWED_PLUGIN_KEYS = new Set([
	"name",
	"displayName",
	"description",
	"version",
	"logo",
	"suggestedPrompts",
	"author",
	"homepage",
	"repository",
	"disabled",
]);

const REQUIRED_SKILLS = ["search", "remember", "forget", "status", "pause", "resume"];

const METADATA_ALLOW_FILES = new Set([
	"package.json",
	"plugin.json",
	"LICENSE",
	"README.md",
	"CHANGELOG.md",
	"SECURITY.md",
	".github/workflows/release.yml",
	".github/ISSUE_TEMPLATE/bug_report.md",
	".github/ISSUE_TEMPLATE/feature_request.md",
	".github/PULL_REQUEST_TEMPLATE.md",
]);

const FORBIDDEN_FILE_PATTERNS = [
	/(^|\/)config\.json$/,
	/(^|\/)secrets\.json$/,
	/(^|\/)\.env(\..+)?$/,
	/\.db(-wal|-shm)?$/,
	/\.sqlite(-wal|-shm)?$/,
	/\.tgz$/,
];

const HOME_PATH_RE = new RegExp(`(?:\\/${"home"}|\\/${"Users"})\\/[a-zA-Z0-9._-]+`, "g");

const SECRET_PATTERNS = [
	{ name: "OpenAI-style key", re: new RegExp(`\\b${"sk"}-[A-Za-z0-9_-]{8,}`, "g") },
	{ name: "Mem0 Cloud key", re: new RegExp(`\\b${"m0"}-[A-Za-z0-9_-]{8,}`, "g") },
	{ name: "Mem0 secret key", re: new RegExp(`\\b${"m0"}${"sk"}_[A-Za-z0-9_-]{6,}`, "g") },
	{ name: "GitHub PAT", re: new RegExp(`\\b${"ghp"}_[A-Za-z0-9]{10,}`, "g") },
	{ name: "npm token", re: new RegExp(`\\b${"npm"}_[A-Za-z0-9]{10,}`, "g") },
];

const DESTRUCTIVE_CALL_PATTERNS = [
	{ name: "reset call", re: new RegExp(`\\.${"reset"}\\s*\\(`) },
	{ name: "deleteCol call", re: new RegExp(`\\.${"deleteCol"}\\s*\\(`) },
	{ name: "deleteAll call", re: new RegExp(`\\.${"deleteAll"}\\s*\\(`) },
	{ name: "reset endpoint", re: new RegExp(`["'\`]\\/${"reset"}["'\`]`) },
	{ name: "unscoped DELETE /memories", re: new RegExp(`DELETE[^\\n]*\\/memories(?![\\/\\$\\{])`) },
];

function gitFileList() {
	const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
		.split("\0")
		.filter(Boolean);
	const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
		cwd: ROOT,
		encoding: "utf8",
	})
		.split("\0")
		.filter(Boolean);
	return [...new Set([...tracked, ...untracked])].sort();
}

function npmPackFileList() {
	const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
		cwd: ROOT,
		encoding: "utf8",
	});
	const parsed = JSON.parse(out);
	const entry = Array.isArray(parsed) ? parsed[0] : parsed;
	return (entry?.files ?? []).map((f) => f.path);
}

function walkCodeFiles(relDir) {
	const absDir = path.join(ROOT, relDir);
	if (!existsSync(absDir)) return [];
	const out = [];
	for (const entry of readdirSync(absDir, { withFileTypes: true })) {
		const rel = path.join(relDir, entry.name);
		if (entry.isDirectory()) {
			out.push(...walkCodeFiles(rel));
		} else if (entry.isFile() && /\.(mjs|js|cjs)$/.test(entry.name)) {
			out.push(rel);
		}
	}
	return out;
}

const failures = [];
function fail(msg) {
	failures.push(msg);
}

// 1. Forbidden files in git tree & npm pack tarball
const repoFiles = gitFileList();
let packFiles = [];
try {
	packFiles = npmPackFileList();
} catch (error) {
	fail(`npm pack --dry-run --json failed: ${error?.message ?? error}`);
}

for (const file of new Set([...repoFiles, ...packFiles])) {
	for (const pattern of FORBIDDEN_FILE_PATTERNS) {
		if (pattern.test(file)) {
			fail(`Forbidden file present: ${file}`);
		}
	}
}

for (const file of packFiles) {
	if (/^(test|scripts|\.github)\//.test(file)) {
		fail(`Dev-only path included in npm pack tarball: ${file}`);
	}
}

// 2. Content scan for local home paths, secret prefixes, and AUDIT_FORBIDDEN_REGEX
const extraForbiddenRaw = process.env.AUDIT_FORBIDDEN_REGEX || "";
const extraForbiddenRe = extraForbiddenRaw ? new RegExp(extraForbiddenRaw, "gi") : null;

for (const relPath of new Set([...repoFiles, ...packFiles])) {
	const fullPath = path.join(ROOT, relPath);
	let content;
	try {
		const fd = openSync(fullPath, "r");
		try {
			const st = fstatSync(fd);
			if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
			content = readFileSync(fd, "utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		continue;
	}

	const homeMatches = content.match(HOME_PATH_RE);
	if (homeMatches) {
		fail(`Hardcoded local home path in ${relPath}: ${homeMatches[0]}`);
	}

	for (const { name, re } of SECRET_PATTERNS) {
		re.lastIndex = 0;
		const match = re.exec(content);
		if (match) {
			fail(`Potential secret (${name}) in ${relPath}: ${match[0].slice(0, 8)}...`);
		}
	}

	if (extraForbiddenRe) {
		let textToScan = content;
		if (METADATA_ALLOW_FILES.has(relPath)) {
			textToScan = textToScan.replace(/Brandon Nuttall/g, "").replace(/brandon-nuttall/g, "");
		}
		extraForbiddenRe.lastIndex = 0;
		const match = extraForbiddenRe.exec(textToScan);
		if (match) {
			fail(`AUDIT_FORBIDDEN_REGEX matched "${match[0]}" in ${relPath}`);
		}
	}
}

// 3. Manifest & dependency pin checks
let pkg;
let manifest;
try {
	pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
} catch (error) {
	fail(`Failed to read package.json: ${error?.message ?? error}`);
}
try {
	manifest = JSON.parse(readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
} catch (error) {
	fail(`Failed to read plugin.json: ${error?.message ?? error}`);
}

if (pkg && manifest) {
	if (manifest.version !== pkg.version) {
		fail(`Version mismatch: plugin.json (${manifest.version}) !== package.json (${pkg.version})`);
	}
	const extraKeys = Object.keys(manifest).filter((k) => !ALLOWED_PLUGIN_KEYS.has(k));
	if (extraKeys.length > 0) {
		fail(`plugin.json has disallowed top-level keys: ${extraKeys.join(", ")}`);
	}
	if (pkg.dependencies?.["@qdrant/js-client-rest"] !== "1.18.0") {
		fail(
			`package.json dependencies["@qdrant/js-client-rest"] must be exact "1.18.0" (got "${pkg.dependencies?.["@qdrant/js-client-rest"]}")`,
		);
	}
	if (pkg.overrides?.["@qdrant/js-client-rest"] !== "1.18.0") {
		fail(
			`package.json overrides["@qdrant/js-client-rest"] must be exact "1.18.0" (got "${pkg.overrides?.["@qdrant/js-client-rest"]}")`,
		);
	}
}

// 4. hooks.json, rules/AGENTS.md, skills/*, and bin/cli.mjs
const hooksPath = path.join(ROOT, "hooks.json");
if (!existsSync(hooksPath)) {
	fail("Missing hooks.json at plugin root");
} else {
	try {
		JSON.parse(readFileSync(hooksPath, "utf8"));
	} catch (error) {
		fail(`Invalid hooks.json: ${error?.message ?? error}`);
	}
}

const agentsPath = path.join(ROOT, "rules", "AGENTS.md");
if (!existsSync(agentsPath)) {
	fail("Missing rules/AGENTS.md");
} else {
	const agentsText = readFileSync(agentsPath, "utf8");
	if (/^---\r?\n/.test(agentsText)) {
		fail("rules/AGENTS.md must not have leading YAML frontmatter");
	}
}

for (const skill of REQUIRED_SKILLS) {
	const skillPath = path.join(ROOT, "skills", skill, "SKILL.md");
	if (!existsSync(skillPath)) {
		fail(`Missing required skill: skills/${skill}/SKILL.md`);
	} else {
		const text = readFileSync(skillPath, "utf8");
		if (!/^---\r?\n[\s\S]*?\r?\n---/.test(text)) {
			fail(`Skill missing valid YAML frontmatter: skills/${skill}/SKILL.md`);
		}
	}
}

const cliPath = path.join(ROOT, "bin", "cli.mjs");
if (!existsSync(cliPath)) {
	fail("Missing bin/cli.mjs");
} else {
	const cliText = readFileSync(cliPath, "utf8");
	if (!cliText.startsWith("#!/usr/bin/env node\n")) {
		fail("bin/cli.mjs must start with #!/usr/bin/env node");
	}
	const mode = statSync(cliPath).mode;
	if ((mode & 0o111) === 0) {
		fail("bin/cli.mjs must be executable (0755)");
	}
}

// 5. Destructive call scan in src/ and bin/
for (const relPath of [...walkCodeFiles("src"), ...walkCodeFiles("bin")]) {
	const text = readFileSync(path.join(ROOT, relPath), "utf8");
	for (const { name, re } of DESTRUCTIVE_CALL_PATTERNS) {
		if (re.test(text)) {
			fail(`Forbidden destructive pattern (${name}) found in ${relPath}`);
		}
	}
}

if (failures.length > 0) {
	process.stderr.write(`Release audit FAILED with ${failures.length} violation(s):\n`);
	for (const item of failures) {
		process.stderr.write(`  - ${item}\n`);
	}
	process.exit(1);
}

process.stdout.write(
	`Release audit PASSED (${repoFiles.length} repo files, ${packFiles.length} npm pack files verified).\n`,
);
