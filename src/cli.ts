#!/usr/bin/env node
/**
 * `relay`: a tiny CLI around the @codegraff/relay SDK so end users don't
 * need to clone the service repo to test their token or wire up MCP.
 *
 * Usage:
 *   relay setup  [--token <t>]     # authenticate via browser or save a token
 *   relay whoami [--token <t>]     # check the token resolves to an Identity
 *   relay mcp    [--token <t>]     # print a Claude Code MCP setup command (pipe to sh to apply)
 *   relay logout                   # delete token and revoke agent
 *   relay doctor                   # run diagnostics
 *
 * Token lookup order:
 *   1. --token / -t flag
 *   2. RELAY_TOKEN environment variable
 *   3. ~/.relay/token file
 */
import { createClient, identityWhoami, revokeAgent } from "./client";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execSync, spawn } from "node:child_process";

const BASE = process.env.RELAY_BASE_URL ?? "https://relay.codegraff.com/api/v1";
const MCP = process.env.RELAY_MCP_URL ?? "https://relay.codegraff.com/api/mcp";
const AUTH_URL = "https://relay.codegraff.com/app/cli-auth";
const TOKEN_DIR = path.join(process.env.HOME ?? "~", ".relay");
const TOKEN_PATH = path.join(TOKEN_DIR, "token");

const VERSION = "0.3.4";

function readTokenFile(): string | null {
	try {
		const t = fs.readFileSync(TOKEN_PATH, "utf-8").trim();
		return t || null;
	} catch {
		return null;
	}
}

/** Decode a JWT payload without any dependency: base64url-decode the middle segment. */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const seg = parts[1];
		// base64url → base64
		const b64 = seg.replace(/-/g, "+").replace(/_/g, "/");
		const json = Buffer.from(b64, "base64").toString("utf-8");
		return JSON.parse(json);
	} catch {
		return null;
	}
}

function parseArgs(argv: string[]): {
	cmd: string | null;
	token: string | null;
	help: boolean;
} {
	const rest = argv.slice(2);
	let token: string | null = null;
	let flagToken = false;
	let help = false;
	let cmd: string | null = null;
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--help" || a === "-h") help = true;
		else if (a === "--token" || a === "-t") {
			token = rest[++i] ?? null;
			flagToken = true;
		} else if (!cmd && !a.startsWith("-")) cmd = a;
	}
	// Fallback: env var → token file
	if (!token) token = process.env.RELAY_TOKEN ?? null;
	if (!token) token = readTokenFile();
	return { cmd, token, help };
}

function printHelp(): void {
	console.log(`relay: CLI for the CodeGraff relay SDK

Usage:
  relay setup  [--token <t>]   Authenticate via browser (or save a provided token)
  relay whoami [--token <t>]   Resolve the token to an Identity and print it
  relay mcp    [--token <t>]   Print a Claude Code MCP setup command (pipe to sh to apply)
  relay logout                 Delete token and revoke the agent
  relay doctor                 Run diagnostics and check configuration

Token lookup order:
  1. --token / -t flag
  2. RELAY_TOKEN environment variable
  3. ~/.relay/token file

Token file:
  ${TOKEN_PATH}

Environment:
  RELAY_BASE_URL   override the REST base (default ${BASE})
  RELAY_MCP_URL    override the MCP URL  (default ${MCP})
`);
}

async function cmdWhoami(token: string, jsonOutput: boolean): Promise<number> {
	const client = createClient({ baseUrl: BASE, token });
	const res = await identityWhoami({ client });
	if (res.error) {
		console.error("✖ whoami failed:", JSON.stringify(res.error, null, 2));
		return 1;
	}
	if (jsonOutput) {
		console.log(JSON.stringify(res.data, null, 2));
	} else {
		const d = res.data as Record<string, unknown>;
		const id = (d.agentId ?? d.id ?? d.sub ?? "unknown") as string;
		const org = (d.orgId ?? d.org ?? "") as string;
		const kind = (d.kind ?? d.type ?? "") as string;
		const scopes = Array.isArray(d.scopes) ? (d.scopes as string[]).join(", ") : (d.scopes ?? "") as string;
		console.log(`Signed in as agent ${id}`);
		if (org) console.log(`  org:    ${org}`);
		if (kind) console.log(`  kind:   ${kind}`);
		if (scopes) console.log(`  scopes: ${scopes}`);
	}
	return 0;
}

function cmdMcp(token: string): number {
	const hasTokenFile = readTokenFile() !== null;
	if (hasTokenFile) {
		console.log(`export RELAY_TOKEN=$(cat ~/.relay/token)
claude mcp remove relay 2>/dev/null || true
claude mcp add --transport http relay \\
  ${MCP} \\
  --header "Authorization: Bearer $RELAY_TOKEN"`);
	} else {
		console.log(`claude mcp remove relay 2>/dev/null || true
claude mcp add --transport http relay \\
  ${MCP} \\
  --header "Authorization: Bearer ${token}"`);
	}
	return 0;
}

async function cmdLogout(): Promise<number> {
	const token = readTokenFile();
	let revoked = false;

	if (token) {
		// Try to revoke the agent via API
		const payload = decodeJwtPayload(token);
		const agentId = payload?.sub as string | undefined;
		if (agentId) {
			try {
				const client = createClient({ baseUrl: BASE, token });
				const res = await revokeAgent({ client, path: { agentId } });
				if (!res.error) revoked = true;
			} catch {
				// revoke failed — continue with deletion
			}
		}
	}

	// Delete token file
	try {
		fs.unlinkSync(TOKEN_PATH);
	} catch {
		// file didn't exist — that's fine
	}

	if (revoked) {
		console.log("✓ Token deleted. Agent revoked.");
	} else {
		console.log("✓ Token deleted.");
	}
	return 0;
}

async function cmdDoctor(): Promise<number> {
	let allPass = true;
	const check = (pass: boolean, label: string) => {
		console.log(`  ${pass ? "✓" : "✖"} ${label}`);
		if (!pass) allPass = false;
	};

	console.log("relay doctor\n");

	// 1. Token file exists
	const token = readTokenFile();
	check(token !== null, "~/.relay/token exists and is readable");
	if (!token) console.log("    → Run: relay setup");

	// 2. JWT not expired
	let jwtValid = false;
	if (token) {
		const payload = decodeJwtPayload(token);
		if (payload && typeof payload.exp === "number") {
			jwtValid = payload.exp * 1000 > Date.now();
		}
	}
	check(jwtValid, "JWT exp claim is in the future");
	if (!jwtValid && token) console.log("    → Run: relay setup (token expired)");

	// 3. whoami works
	let whoamiOk = false;
	if (token) {
		try {
			const client = createClient({ baseUrl: BASE, token });
			const res = await identityWhoami({ client });
			whoamiOk = !res.error;
		} catch {}
	}
	check(whoamiOk, "identityWhoami succeeds against the server");
	if (!whoamiOk && token) console.log("    → Check network or run: relay setup");

	// 4. mcpsync in PATH
	let hasMcpSync = false;
	try {
		execSync("which mcpsync", { stdio: "ignore" });
		hasMcpSync = true;
	} catch {}
	check(hasMcpSync, "mcpsync is in PATH");
	if (!hasMcpSync) console.log("    → Install: curl -fsSL https://mcpsync.codegraff.com | bash");

	// 5. relay configured in ~/.mcpconfig.json
	let mcpConfigOk = false;
	try {
		const mcpConfigPath = path.join(process.env.HOME ?? "~", ".mcpconfig.json");
		const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf-8"));
		mcpConfigOk = !!(mcpConfig?.mcpServers?.relay);
	} catch {}
	check(mcpConfigOk, "relay configured in ~/.mcpconfig.json");
	if (!mcpConfigOk) console.log("    → Run: relay setup (will auto-configure mcpsync)");

	// 6. relay configured in ~/.claude.json
	let claudeConfigOk = false;
	try {
		const claudePath = path.join(process.env.HOME ?? "~", ".claude.json");
		const claudeConfig = JSON.parse(fs.readFileSync(claudePath, "utf-8"));
		const entry = claudeConfig?.mcpServers?.relay;
		claudeConfigOk = !!(entry && entry.type);
	} catch {}
	check(claudeConfigOk, "relay configured in ~/.claude.json (with type)");
	if (!claudeConfigOk) console.log("    → Run: relay mcp | sh");

	console.log("");
	return allPass ? 0 : 1;
}

function saveToken(token: string): void {
	fs.mkdirSync(TOKEN_DIR, { recursive: true });
	fs.writeFileSync(TOKEN_PATH, token + "\n", { mode: 0o600 });
}

function openBrowser(url: string): void {
	const plat = process.platform;
	try {
		if (plat === "darwin") {
			execSync(`open ${JSON.stringify(url)}`, { stdio: "ignore" });
		} else if (plat === "win32") {
			execSync(`start "" ${JSON.stringify(url)}`, { stdio: "ignore" });
		} else {
			execSync(`xdg-open ${JSON.stringify(url)}`, { stdio: "ignore" });
		}
	} catch {
		console.log(`  Open this URL manually: ${url}`);
	}
}

/** Resolve the concrete `mcpsync` binary (full path) that `which` finds.
 *  This is the key hardening against machines that have multiple versions of
 *  mcpsync in $PATH (the exact situation that caused the original --transport
 *  failures even after the 0.3.3 guard).
 */
function resolveMcpSyncBin(): string | null {
	try {
		const p = execSync("which mcpsync", {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return p || null;
	} catch {
		return null;
	}
}

function tryMcpSync(token: string): void {
	let hasMcpSync = false;
	try {
		execSync("which mcpsync", { stdio: "ignore" });
		hasMcpSync = true;
	} catch {}

	if (!hasMcpSync) {
		hasMcpSync = installOrUpgradeMcpSync();
	} else {
		// Binary exists — but it may be too old to understand the flags we need (pre-0.0.2).
		const ver = getMcpSyncVersion();
		if (mcpSyncVersionTooOld(ver)) {
			console.log(`\n⚠ Your mcpsync (${ver ?? "unknown version"}) is too old for --transport http.`);
			console.log("  Upgrading via the official installer...");
			hasMcpSync = installOrUpgradeMcpSync();
		}
	}

	if (hasMcpSync) {
		console.log("\n⚙ Wiring up MCP via mcpsync...");
		try {
			execSync(
				`mcpsync add relay --url ${JSON.stringify(MCP)} --transport http --header ${JSON.stringify(`Authorization: Bearer ${token}`)}`,
				{ stdio: "inherit" },
			);
			try {
				execSync("mcpsync sync", { stdio: "inherit" });
			} catch {}
			console.log("✓ relay synced to all your AI tools.");
		} catch (e) {
			const msg = (e as Error).message || String(e);
			console.error("⚠ mcpsync add failed:", msg);
			if (msg.includes("Unknown flag") && msg.includes("transport")) {
				console.log("\n  Your installed mcpsync does not understand --transport.\n  Please upgrade it (curl -fsSL https://mcpsync.codegraff.com | bash), then re-run: relay setup\n");
			}
			console.log(`\nFallback: wire up Claude Code only:\n  relay mcp | sh\n`);
		}
	}
}

/** Probe the installed mcpsync version (if any). Returns e.g. "0.0.4" or null. */
function getMcpSyncVersion(): string | null {
	try {
		const out = execSync("mcpsync --version", {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const m = out.match(/(\d+\.\d+\.\d+)/);
		return m ? m[1] : null;
	} catch {
		return null;
	}
}

/** Returns true if the detected version is known to be too old for --transport http + --header. */
function mcpSyncVersionTooOld(ver: string | null): boolean {
	if (!ver) return true;
	const parts = ver.split(".").map((n) => parseInt(n, 10));
	const [maj = 0, min = 0, pat = 0] = parts;
	// First version with --transport / --header was 0.0.2 (May 2026).
	if (maj === 0 && min === 0 && pat < 2) return true;
	return false;
}

/** Shared install/upgrade routine (used for both missing and too-old cases).
 *  Returns whether we now have a usable mcpsync.
 */
function installOrUpgradeMcpSync(): boolean {
	try {
		execSync("curl -fsSL https://mcpsync.codegraff.com | bash", { stdio: "inherit" });
		console.log("✓ mcpsync installed / upgraded.");
		return true;
	} catch (e) {
		console.error("⚠ Failed to install/upgrade mcpsync:", (e as Error).message);
		console.log(`\nTo wire up MCP manually:\n  relay mcp | sh\n`);
		return false;
	}
}

async function cmdSetup(flagToken: string | null): Promise<number> {
	// If --token was explicitly passed, skip browser flow
	if (flagToken) {
		console.log("Saving provided token...");
		saveToken(flagToken);
		const client = createClient({ baseUrl: BASE, token: flagToken });
		const res = await identityWhoami({ client });
		if (res.error) {
			console.error("✖ Token verification failed:", JSON.stringify(res.error, null, 2));
			return 1;
		}
		console.log("✓ Authenticated as:", JSON.stringify(res.data, null, 2));
		tryMcpSync(flagToken);
		return 0;
	}

	// Token rotation: check existing token
	const existingToken = readTokenFile();
	let oldAgentId: string | null = null;
	if (existingToken) {
		const payload = decodeJwtPayload(existingToken);
		oldAgentId = (payload?.sub as string) ?? null;
		if (oldAgentId) {
			console.log(`Existing token found (agent ${oldAgentId}). Re-running setup will mint a new token.`);
		}
	}

	// Browser-based OAuth-like flow
	const state = crypto.randomBytes(16).toString("hex");

	return new Promise<number>((resolve) => {
		const server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", `http://localhost`);
			if (url.pathname !== "/callback") {
				res.writeHead(404);
				res.end("Not found");
				return;
			}

			const cbToken = url.searchParams.get("token");
			const cbState = url.searchParams.get("state");

			if (cbState !== state) {
				res.writeHead(403);
				res.end("State mismatch. Possible CSRF. Please try again.");
				return;
			}

			if (!cbToken) {
				res.writeHead(400);
				res.end("Missing token parameter.");
				return;
			}

			res.writeHead(200, { "Content-Type": "text/html" });
			res.end(`<!DOCTYPE html>
<html>
<head><title>CodeGraff relay</title><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#0a0a0a;color:#fafafa;">
<div style="text-align:center;max-width:24rem;">
  <h1 style="color:#22c55e;font-size:1.5rem;">&#10003; Authorized!</h1>
  <p style="color:#a1a1aa;margin:1rem 0;">Your CLI is authenticated. You can close this tab.</p>
  <div style="display:flex;gap:0.75rem;justify-content:center;margin-top:1.5rem;">
    <a href="https://relay.codegraff.com/app" style="color:#3b82f6;text-decoration:none;font-size:0.875rem;">Open Dashboard</a>
    <span style="color:#3f3f46;">·</span>
    <a href="https://www.npmjs.com/package/@codegraff/relay" style="color:#3b82f6;text-decoration:none;font-size:0.875rem;">npm</a>
    <span style="color:#3f3f46;">·</span>
    <a href="https://github.com/justrach/relay-sdk" style="color:#3b82f6;text-decoration:none;font-size:0.875rem;">GitHub</a>
  </div>
</div>
</body>
</html>`);

			// Save and verify
			(async () => {
				clearTimeout(timeout);
				clearInterval(dots);
				process.stdout.write("\n");
				saveToken(cbToken);
				console.log("✓ Token received and saved to ~/.relay/token");

				// Token rotation: note if agent changed
				const newPayload = decodeJwtPayload(cbToken);
				const newAgentId = (newPayload?.sub as string) ?? null;
				if (oldAgentId && newAgentId && oldAgentId !== newAgentId) {
					console.log(`  (agent changed: ${oldAgentId} → ${newAgentId})`);
				}

				const client = createClient({ baseUrl: BASE, token: cbToken });
				const whoami = await identityWhoami({ client });
				if (whoami.error) {
					console.error("⚠ Token saved but verification failed:", JSON.stringify(whoami.error, null, 2));
				} else {
					console.log("✓ Authenticated as:", JSON.stringify(whoami.data, null, 2));
				}

				tryMcpSync(cbToken);
				server.close();
				resolve(0);
			})();
		});

		// Progress indicator: print dots every 2s while waiting
		let dots: ReturnType<typeof setInterval>;

		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			const authUrl = `${AUTH_URL}?port=${port}&state=${state}`;
			console.log("Opening browser to sign in... Waiting for authorization.");
			openBrowser(authUrl);
			console.log(`  (If the browser didn't open, visit: ${authUrl})`);

			dots = setInterval(() => {
				process.stdout.write(".");
			}, 2000);
		});

		const timeout = setTimeout(() => {
			clearInterval(dots);
			process.stdout.write("\n");
			console.error("✖ Timed out waiting for authorization (120s). Please try again.");
			server.close();
			resolve(1);
		}, 120_000);
	});
}

async function main(): Promise<void> {
	// Handle --version / -V before anything else
	if (process.argv.includes("--version") || process.argv.includes("-V")) {
		console.log(VERSION);
		process.exit(0);
	}

	const { cmd, token, help } = parseArgs(process.argv);

	if (help || !cmd) {
		printHelp();
		process.exit(cmd ? 0 : 1);
	}

	// Commands that don't require a token
	if (cmd === "setup") {
		// Re-parse to check if --token was explicitly passed as a flag
		let explicitToken: string | null = null;
		const rest = process.argv.slice(2);
		for (let i = 0; i < rest.length; i++) {
			if (rest[i] === "--token" || rest[i] === "-t") {
				explicitToken = rest[++i] ?? null;
			}
		}
		process.exit(await cmdSetup(explicitToken));
	}

	if (cmd === "logout") {
		process.exit(await cmdLogout());
	}

	if (cmd === "doctor") {
		process.exit(await cmdDoctor());
	}

	if (!token) {
		console.error("✖ No token. Pass --token, set RELAY_TOKEN, or run `relay setup`.");
		console.error("  Grab one from https://relay.codegraff.com/app/settings");
		process.exit(2);
	}

	switch (cmd) {
		case "whoami":
			process.exit(await cmdWhoami(token, process.argv.includes("--json")));
		// biome-ignore lint/suspicious/noFallthroughSwitchClause: handled by exit
		case "mcp":
			process.exit(cmdMcp(token));
		default:
			console.error(`✖ Unknown command: ${cmd}`);
			printHelp();
			process.exit(1);
	}
}

main().catch((e) => {
	console.error("✖ Unhandled error:", e);
	process.exit(1);
});
