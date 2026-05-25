#!/usr/bin/env node
/**
 * postinstall hook for @codegraff/relay.
 *
 * Prints a welcome message nudging the user to run `relay setup`.
 */

// Escape hatch: skip postinstall entirely
if (process.env.RELAY_SKIP_POSTINSTALL) {
	process.exit(0);
}

// Skip in CI / non-interactive environments
if (!process.stdin.isTTY) {
	process.exit(0);
}

const msg = [
	"",
	"┌─────────────────────────────────────────┐",
	"│                                         │",
	"│   relay installed successfully!         │",
	"│                                         │",
	"│   Run `relay setup` to authenticate     │",
	"│   and wire MCP into your AI tools.      │",
	"│                                         │",
	"└─────────────────────────────────────────┘",
	"",
].join("\n");
console.log(msg);
process.exit(0);
