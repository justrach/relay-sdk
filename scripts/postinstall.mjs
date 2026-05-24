#!/usr/bin/env node
/**
 * postinstall hook for @codegraff/relay.
 *
 * If running in an interactive terminal and ~/.relay/token doesn't exist,
 * nudge the user to run `relay setup`.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

// Escape hatch: skip postinstall entirely
if (process.env.RELAY_SKIP_POSTINSTALL) {
	process.exit(0);
}

const TOKEN_PATH = path.join(process.env.HOME ?? "~", ".relay", "token");

// Skip in CI / non-interactive environments
if (!process.stdin.isTTY) {
	process.exit(0);
}

// Already configured?
try {
	const t = fs.readFileSync(TOKEN_PATH, "utf-8").trim();
	if (t) {
		console.log("relay: already configured ✓");
		process.exit(0);
	}
} catch {
	// token file doesn't exist — continue
}

// Check if the built CLI exists
const cliPath = path.join(
	path.dirname(new URL(import.meta.url).pathname),
	"..",
	"dist",
	"cli.cjs",
);

if (!fs.existsSync(cliPath)) {
	// dist/ hasn't been built yet (e.g. local dev install before build).
	// Print a hint instead of crashing.
	console.log("");
	console.log("relay: run \`relay setup\` to authenticate and wire up MCP.");
	console.log("");
	process.exit(0);
}

console.log("");
console.log("relay: setting up authentication...");
console.log("");

const child = spawn(process.execPath, [cliPath, "setup"], {
	stdio: "inherit",
});

child.on("exit", (code) => {
	process.exit(code ?? 0);
});

child.on("error", (err) => {
	console.error("relay: postinstall setup failed:", err.message);
	console.log("  Run \`relay setup\` manually to authenticate.");
	process.exit(0); // don't fail the install
});
