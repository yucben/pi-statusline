import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";
import {
	GOOGLE_AI_ULTRA_PROVIDER,
	GeminiPoolTracker,
	OAUTH_GRANT_TTL_MS,
	classifyUltraErrorText,
	fmtPoolTokens,
	formatGeminiPoolDetail,
	parseResetDurationMs,
	parseRetryAfterSeconds,
	parseUltraSessionText,
	resolvePoolDisplay,
} from "../src/gemini-pool.ts";
import { iconsFor } from "../src/icons.ts";
import { paintChip, paintColor, resolveStyle } from "../src/palette.ts";
import { renderSegments } from "../src/render.ts";
import { type SegmentInput, buildSegments } from "../src/segments.ts";
import type { Part } from "../src/types.ts";

/** Real captured HTTP 200 headers from `POST .../v1beta/interactions:createPerUserQuota`. */
const REAL_ULTRA_200_HEADERS: Record<string, string> = {
	"alt-svc": 'h3=":443"; ma=2592000,h3-29=":443"; ma=2592000',
	"content-encoding": "gzip",
	"content-type": "text/event-stream",
	date: "Thu, 10 Dec 2026 02:56:42 GMT",
	server: "scaffolding on HTTPServer2",
	"server-timing": "gfet4t7; dur=2518",
	"transfer-encoding": "chunked",
	vary: "Origin, X-Origin, Referer",
	"x-content-type-options": "nosniff",
	"x-frame-options": "SAMEORIGIN",
	"x-xss-protection": "0",
};

test("parseRetryAfterSeconds handles delta-seconds, HTTP-date, and invalid inputs", () => {
	const now = Date.parse("2026-12-10T03:00:00Z");
	assert.equal(parseRetryAfterSeconds({ "Retry-After": "30" }, now), 30);
	assert.equal(parseRetryAfterSeconds({ "retry-after": "273600" }, now), 273600);
	assert.equal(parseRetryAfterSeconds({ "Retry-After": "Thu, 10 Dec 2026 03:05:00 GMT" }, now), 300);
	assert.equal(parseRetryAfterSeconds(REAL_ULTRA_200_HEADERS, now), null);
	assert.equal(parseRetryAfterSeconds({ "retry-after": "bogus" }, now), null);
});

test("parseResetDurationMs and classifyUltraErrorText match Pi google-interactions error shapes", () => {
	assert.equal(parseResetDurationMs("Resets in 3d 4h. Learn more: https://ai.dev/connect"), (3 * 86400 + 4 * 3600) * 1000);
	assert.equal(parseResetDurationMs("Monthly Google AI Ultra allowance reached (resets in 5h 18m)."), (5 * 3600 + 18 * 60) * 1000);
	assert.equal(parseResetDurationMs("Please retry in 45s."), 45_000);
	assert.equal(parseResetDurationMs("Internal server error"), null);

	assert.equal(
		classifyUltraErrorText("429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 2d 5h."),
		"allowance",
	);
	assert.equal(classifyUltraErrorText("429 Monthly Google AI Ultra allowance reached (resets in 12h)."), "allowance");
	assert.equal(classifyUltraErrorText("401 Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again."), "auth");
	assert.equal(classifyUltraErrorText("429 Resource exhausted: rate limit exceeded"), "burst");
	assert.equal(classifyUltraErrorText("503 Service unavailable"), "other");
});

test("fmtPoolTokens keeps visible sub-10M resolution and stays compact", () => {
	assert.equal(fmtPoolTokens(0), "0");
	assert.equal(fmtPoolTokens(850), "850");
	assert.equal(fmtPoolTokens(1_500), "1.5k");
	assert.equal(fmtPoolTokens(185_400), "185k");
	assert.equal(fmtPoolTokens(1_000_000), "1M");
	assert.equal(fmtPoolTokens(1_046_624), "1.05M");
	assert.equal(fmtPoolTokens(12_340_000), "12.3M");
});

test("parseUltraSessionText sums all four shared models and excludes other providers and old months", () => {
	const now = Date.parse("2026-12-10T10:00:00Z");
	const monthStart = Date.parse("2026-12-01T00:00:00Z");
	const dayStart = Date.parse("2026-12-10T00:00:00Z");

	const jsonl = [
		// Previous month: excluded
		JSON.stringify({
			type: "message",
			timestamp: "2026-11-30T23:59:00Z",
			message: { role: "assistant", provider: "google-ai-ultra", model: "gemini-4-neon", usage: { input: 99999, output: 1000, totalTokens: 100999 } },
		}),
		// Earlier this month, not today
		JSON.stringify({
			type: "message",
			timestamp: "2026-12-05T12:00:00Z",
			message: { role: "assistant", provider: "google-ai-ultra", model: "gemini-4-hydrogen", usage: { input: 100000, output: 5000, cacheRead: 50000, reasoning: 2000, totalTokens: 155000 } },
		}),
		// Today on another shared model
		JSON.stringify({
			type: "message",
			timestamp: new Date(now - 60_000).toISOString(),
			message: { role: "assistant", provider: "google-ai-ultra", model: "gemini-3.5-flash-lite", usage: { input: 1081, output: 1, cacheRead: 0, reasoning: 0, totalTokens: 1082 } },
		}),
		// Magpie provider: excluded
		JSON.stringify({
			type: "message",
			timestamp: new Date(now - 30_000).toISOString(),
			message: { role: "assistant", provider: "magpie", model: "group/plan-first-2", usage: { input: 500000, output: 50000, totalTokens: 550000 } },
		}),
		// Malformed line: ignored safely
		"{truncated-json",
	].join("\n");

	const result = parseUltraSessionText(jsonl, monthStart, dayStart);
	assert.equal(result.month.turns, 2);
	assert.equal(result.month.totalTokens, 156082);
	assert.equal(result.month.reasoning, 2000);
	assert.equal(result.today.turns, 1);
	assert.equal(result.today.totalTokens, 1082);
	assert.deepEqual(Object.keys(result.byModel).sort(), ["gemini-3.5-flash-lite", "gemini-4-hydrogen"]);
});

test("GeminiPoolTracker scans incrementally, persists 429 reset across restarts, and never leaks auth secrets", async (t) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-ultra-tracker-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const sessionsDir = path.join(dir, "sessions", "proj-a");
	mkdirSync(sessionsDir, { recursive: true });
	const authPath = path.join(dir, "auth.json");
	const statePath = path.join(dir, "gemini-pool-state.json");

	const fakeRefresh = "1//super-secret-refresh-token-must-never-appear-on-disk";
	writeFileSync(authPath, JSON.stringify({ "google-ai-ultra": { type: "oauth", access: "ya29.secret", refresh: fakeRefresh, expires: Date.now() + 3600_000 } }));

	let clock = Date.parse("2026-12-10T10:00:00Z");
	const sessionFile = path.join(sessionsDir, "s1.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "message",
			timestamp: new Date(clock - 10_000).toISOString(),
			message: { role: "assistant", provider: "google-ai-ultra", model: "gemini-4-neon", usage: { input: 200_000, output: 10_000, cacheRead: 90_000, totalTokens: 300_000 } },
		})}\n`,
	);

	const tracker = new GeminiPoolTracker({ agentDir: dir, now: () => clock });
	await tracker.refresh(clock);

	const s1 = tracker.snapshot(clock);
	assert.equal(s1.month.totalTokens, 300_000);
	assert.equal(s1.month.turns, 1);
	assert.equal(s1.oauthRemainingMs, OAUTH_GRANT_TTL_MS);

	// Verify state file never stores raw refresh token.
	const stateRaw = readFileSync(statePath, "utf8");
	assert.ok(!stateRaw.includes(fakeRefresh), "raw refresh token must never be persisted");
	assert.ok(!stateRaw.includes("ya29.secret"), "raw access token must never be persisted");

	// Optimistic update adds immediately, survives scans before flush, and reconciles cleanly after flush without double counting.
	const newLine = JSON.stringify({
		type: "message",
		timestamp: new Date(clock).toISOString(),
		message: {
			role: "assistant",
			provider: "google-ai-ultra",
			model: "gemini-4-carbon",
			timestamp: clock,
			usage: { input: 50_000, output: 5_000, totalTokens: 55_000 },
		},
	});
	tracker.recordAssistantMessage(JSON.parse(newLine).message, clock);
	assert.equal(tracker.snapshot(clock).month.totalTokens, 355_000);
	// Scan BEFORE the session file is flushed to disk: optimistic turn must NOT vanish!
	await tracker.refresh(clock);
	assert.equal(tracker.snapshot(clock).month.totalTokens, 355_000);
	assert.equal(tracker.snapshot(clock).month.turns, 2);
	// Now flush to disk and rescan: must reconcile to exact same 355k (no double count).
	writeFileSync(sessionFile, `${readFileSync(sessionFile, "utf8")}${newLine}\n`);
	await tracker.refresh(clock);
	assert.equal(tracker.snapshot(clock).month.totalTokens, 355_000);
	assert.equal(tracker.snapshot(clock).month.turns, 2);

	// Forked session file copying the same turns must NOT double-count!
	writeFileSync(path.join(sessionsDir, "s1-fork.jsonl"), readFileSync(sessionFile, "utf8"));
	await tracker.refresh(clock);
	assert.equal(tracker.snapshot(clock).month.totalTokens, 355_000);
	assert.equal(tracker.snapshot(clock).month.turns, 2);

	// Non-google provider responses must be ignored completely.
	assert.equal(tracker.recordResponse("magpie", 429, { "retry-after": "86400" }, clock), false);
	assert.equal(tracker.snapshot(clock).exhausted, false);

	// Real 429 burst (<300s) vs monthly exhaustion (>=300s).
	assert.equal(tracker.recordResponse(GOOGLE_AI_ULTRA_PROVIDER, 429, { "retry-after": "30" }, clock), true);
	assert.equal(tracker.snapshot(clock).burstRetryUntil, clock + 30_000);
	assert.equal(tracker.snapshot(clock).exhausted, false);

	assert.equal(tracker.recordResponse(GOOGLE_AI_ULTRA_PROVIDER, 429, { "retry-after": "172800" }, clock), true);
	assert.equal(tracker.snapshot(clock).exhausted, true);
	assert.equal(tracker.snapshot(clock).exhaustedResetAt, clock + 172_800_000);

	// Wait for serialized save chain and restart a brand-new tracker instance.
	await tracker.flushSaves();
	const restarted = new GeminiPoolTracker({ agentDir: dir, now: () => clock });
	await restarted.refresh(clock);
	assert.equal(restarted.snapshot(clock).exhausted, true);
	assert.equal(restarted.snapshot(clock).exhaustedResetAt, clock + 172_800_000);

	// Normal captured 200 clears exhaustion immediately.
	assert.equal(restarted.recordResponse(GOOGLE_AI_ULTRA_PROVIDER, 200, REAL_ULTRA_200_HEADERS, clock), true);
	assert.equal(restarted.snapshot(clock).exhausted, false);
	await restarted.flushSaves();

	// Detail report stays truthful about local ledger source.
	const detail = formatGeminiPoolDetail(restarted.snapshot(clock), clock);
	assert.match(detail, /local Pi ledger/);
	assert.match(detail, /gemini-4-neon=300k\(1t\)/);
	assert.match(detail, /gemini-4-carbon=55k\(1t\)/);
});

test("review regressions: startup 401 race, first-seen token preserves 401, stale resetAt cleared, sanitized disk state, concurrent saves, midnight rollover", async (t) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-ultra-reg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const authPath = path.join(dir, "auth.json");
	const statePath = path.join(dir, "gemini-pool-state.json");
	writeFileSync(authPath, JSON.stringify({ "google-ai-ultra": { type: "oauth", refresh: "tok-v1" } }));

	// Seed clean persisted state (without refreshHash yet) to simulate first-run + immediate 401 startup race.
	let clock = Date.parse("2026-12-10T23:59:00Z");
	writeFileSync(
		statePath,
		JSON.stringify({
			version: 1,
			exhausted: false,
			exhaustedResetAt: null,
			exhaustedDetectedAt: null,
			authError: false,
			lastErrorCategory: null,
			refreshHash: null,
			tokenFirstSeenAt: null,
		}),
	);

	const tracker = new GeminiPoolTracker({ agentDir: dir, now: () => clock });
	// Live 401 arrives BEFORE first refresh() completes.
	tracker.recordResponse(GOOGLE_AI_ULTRA_PROVIDER, 401, {}, clock);
	await tracker.refresh(clock);
	assert.equal(tracker.snapshot(clock).authError, true, "startup loadState + first-seen refresh token must NOT clear live 401");

	// Rotating to a genuinely NEW refresh token (/login) DOES clear authError.
	writeFileSync(authPath, JSON.stringify({ "google-ai-ultra": { type: "oauth", refresh: "tok-v2-relogged" } }));
	await tracker.refresh(clock);
	assert.equal(tracker.snapshot(clock).authError, false, "new refresh token rotation clears authError");

	// Stale expired resetAt must be cleared when a new allowance error arrives without a duration.
	tracker.recordResponse(GOOGLE_AI_ULTRA_PROVIDER, 429, { "retry-after": "600" }, clock);
	assert.equal(tracker.snapshot(clock).exhausted, true);
	clock += 1_200_000; // past previous resetAt
	assert.equal(tracker.snapshot(clock).exhausted, false);
	tracker.recordAssistantMessage(
		{
			role: "assistant",
			provider: "google-ai-ultra",
			stopReason: "error",
			errorMessage: "429 Monthly Google AI Ultra allowance reached. SecretToken=Bearer_LEAK_TEST",
		},
		clock,
	);
	assert.equal(tracker.snapshot(clock).exhausted, true, "new allowance error without duration must report exhausted");
	assert.equal(tracker.snapshot(clock).exhaustedResetAt, null);

	// Concurrent rapid transitions: 429 -> 200 must leave final state clean on disk, with zero raw error text leaked.
	tracker.recordResponse(GOOGLE_AI_ULTRA_PROVIDER, 200, REAL_ULTRA_200_HEADERS, clock);
	await tracker.flushSaves();
	const diskText = readFileSync(statePath, "utf8");
	assert.ok(!diskText.includes("Bearer_LEAK_TEST"), "raw error message must never be written to disk");
	assert.equal(JSON.parse(diskText).exhausted, false, "serialized save chain preserves final 200 state");

	// Midnight & month rollover immediately reflected by snapshot() without waiting for a scan.
	const dec31 = new Date(2026, 11, 31, 23, 55, 0).getTime();
	const jan01 = new Date(2027, 0, 1, 0, 5, 0).getTime();
	tracker.recordAssistantMessage(
		{
			role: "assistant",
			provider: "google-ai-ultra",
			model: "gemini-4-neon",
			timestamp: dec31,
			usage: { input: 1000, output: 500, totalTokens: 1500 },
		},
		dec31,
	);
	assert.equal(tracker.snapshot(dec31).today.totalTokens, 1500);
	assert.equal(tracker.snapshot(dec31).month.totalTokens, 1500);
	assert.equal(tracker.snapshot(jan01).today.totalTokens, 0, "today resets at midnight");
	assert.equal(tracker.snapshot(jan01).month.totalTokens, 0, "month resets on new calendar month");
});

test("resolvePoolDisplay covers normal, budget, 429 burst, exhaustion, 401, OAuth <24h, and provider switching", () => {
	const now = 1_700_000_000_000;
	const base = {
		source: "local-ledger" as const,
		month: { turns: 16, input: 572_190, output: 18_911, cacheRead: 455_523, reasoning: 7_790, totalTokens: 1_046_624 },
		today: { turns: 16, input: 572_190, output: 18_911, cacheRead: 455_523, reasoning: 7_790, totalTokens: 1_046_624 },
		byModel: { "gemini-4-neon": { turns: 16, totalTokens: 1_046_624 } },
		burstRetryUntil: null,
		exhausted: false,
		exhaustedResetAt: null,
		authError: false,
		oauthRemainingMs: 5 * 86_400_000,
		lastErrorCategory: null,
		monthlyBudgetTokens: null,
		updatedAt: now,
	};

	assert.deepEqual(resolvePoolDisplay(base, { provider: "google-ai-ultra", visibility: "auto", nowMs: now }), {
		text: "1.05M",
		role: "accent",
		urgent: false,
	});
	assert.equal(resolvePoolDisplay(base, { provider: "magpie", visibility: "auto", nowMs: now }), null);
	assert.deepEqual(resolvePoolDisplay(base, { provider: "magpie", visibility: "always", nowMs: now }), {
		text: "1.05M",
		role: "accent",
		urgent: false,
	});
	assert.equal(resolvePoolDisplay(base, { provider: "google-ai-ultra", visibility: "off", nowMs: now }), null);

	// Personal reference budget uses `~` prefix and tier colors.
	assert.deepEqual(
		resolvePoolDisplay({ ...base, monthlyBudgetTokens: 1_200_000 }, { provider: "google-ai-ultra", visibility: "auto", nowMs: now }),
		{ text: "~87%", role: "warning", urgent: true },
	);

	// OAuth < 24h warning.
	assert.deepEqual(
		resolvePoolDisplay({ ...base, oauthRemainingMs: 6 * 3_600_000 }, { provider: "google-ai-ultra", visibility: "auto", nowMs: now }),
		{ text: "1.05M !6h", role: "warning", urgent: true },
	);

	// Burst 429 shows warning even on magpie.
	assert.deepEqual(
		resolvePoolDisplay({ ...base, burstRetryUntil: now + 25_000 }, { provider: "magpie", visibility: "auto", nowMs: now }),
		{ text: "429 25s", role: "warning", urgent: true },
	);

	// Exhausted overrides everything with red countdown.
	assert.deepEqual(
		resolvePoolDisplay(
			{ ...base, exhausted: true, exhaustedResetAt: now + (3 * 86400 + 4 * 3600) * 1000, burstRetryUntil: now + 25_000 },
			{ provider: "magpie", visibility: "auto", nowMs: now },
		),
		{ text: "0% 3d4h", role: "error", urgent: true },
	);

	// Auth error shows relogin.
	assert.deepEqual(
		resolvePoolDisplay({ ...base, authError: true }, { provider: "google-ai-ultra", visibility: "auto", nowMs: now }),
		{ text: "relogin", role: "error", urgent: true },
	);
});

test("config defaults to text style and parses geminiPool overrides safely", () => {
	const defaults = loadConfig({});
	assert.equal(defaults.style, "text");
	assert.equal(defaults.separator, " · ");
	assert.equal(defaults.geminiPool.visibility, "auto");
	assert.equal(defaults.geminiPool.monthlyBudgetTokens, null);
	assert.ok(defaults.segments.includes("geminiPool"));

	const custom = loadConfig({
		getSettings: () => ({
			statusline: {
				style: "chips",
				geminiPool: { visibility: "always", monthlyBudgetTokens: 25_000_000, refreshTtlMs: 500 },
			},
		}),
	});
	assert.equal(custom.style, "chips");
	assert.equal(custom.separator, " ");
	assert.equal(custom.geminiPool.visibility, "always");
	assert.equal(custom.geminiPool.monthlyBudgetTokens, 25_000_000);
	assert.equal(custom.geminiPool.refreshTtlMs, 2_000); // clamped
});

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

/** Portable zero-dependency width helper (matches pi-tui for ASCII, Nerd glyphs, and emoji). */
function fallbackVisibleWidth(text: string): number {
	let w = 0;
	for (const ch of stripAnsi(text)) {
		const cp = ch.codePointAt(0) ?? 0;
		// Wide emoji (e.g. ✨ U+2728, 🧠 U+1F9E0, 🌿 U+1F33F, ⚡ U+26A1, 🚀 U+1F680)
		w += cp >= 0x1f300 && cp <= 0x1faff ? 2 : cp === 0x2728 || cp === 0x26a1 ? 2 : 1;
	}
	return w;
}

function fallbackTruncateToWidth(text: string, limit: number, ellipsis = ""): string {
	const plain = stripAnsi(text);
	if (fallbackVisibleWidth(plain) <= limit) return text;
	const budget = Math.max(0, limit - fallbackVisibleWidth(ellipsis));
	let out = "";
	let used = 0;
	for (const ch of plain) {
		const cw = fallbackVisibleWidth(ch);
		if (used + cw > budget) break;
		out += ch;
		used += cw;
	}
	return out + ellipsis;
}

async function loadWidthTools(): Promise<{
	visibleWidth(s: string): number;
	truncateToWidth(s: string, w: number, e?: string): string;
}> {
	try {
		const tui = await import("@earendil-works/pi-tui");
		return { visibleWidth: tui.visibleWidth, truncateToWidth: tui.truncateToWidth };
	} catch {
		return { visibleWidth: fallbackVisibleWidth, truncateToWidth: fallbackTruncateToWidth };
	}
}

test("layout regression: zero overflow across 60/80/100/120/160 columns with visibleWidth and <1ms render", async () => {
	const { visibleWidth, truncateToWidth } = await loadWidthTools();

	const input: SegmentInput = {
		cwd: "/home/windiro/projects/home",
		providerId: "google-ai-ultra",
		modelId: "gemini-4-neon",
		thinkingLevel: "high",
		branch: "feat/statusline-ultra",
		repo: true,
		insertions: 42,
		deletions: 7,
		ahead: 1,
		behind: 0,
		contextPercent: 18,
		contextWindow: 1_048_576,
		geminiPool: {
			source: "local-ledger",
			month: { turns: 16, input: 572_190, output: 18_911, cacheRead: 455_523, reasoning: 7_790, totalTokens: 1_046_624 },
			today: { turns: 16, input: 572_190, output: 18_911, cacheRead: 455_523, reasoning: 7_790, totalTokens: 1_046_624 },
			byModel: { "gemini-4-neon": { turns: 16, totalTokens: 1_046_624 } },
			burstRetryUntil: null,
			exhausted: false,
			exhaustedResetAt: null,
			authError: false,
			oauthRemainingMs: 5 * 86_400_000,
			lastErrorCategory: null,
			monthlyBudgetTokens: null,
			updatedAt: Date.now(),
		},
		cacheHitRate: 42,
		tokensPerSecond: 64.2,
		durationMs: 12 * 60_000,
		statuses: new Map([["bg", "2 jobs"]]),
	};

	const widths = [60, 80, 100, 120, 160];
	for (const iconSet of ["nerd", "emoji", "none"] as const) {
		const segments = buildSegments(input, { icons: iconsFor(iconSet), geminiPoolVisibility: "auto" });
		for (const styleMode of ["chips", "text"] as const) {
			for (const appearance of ["dark", "light"] as const) {
				const resolved = resolveStyle(styleMode, appearance, "truecolor");
				const sep = styleMode === "chips" ? " " : " · ";
				const paint = (parts: Part[], chip: boolean): string => {
					const first = parts[0];
					if (!first) return "";
					if (resolved.kind === "chips") {
						return chip ? paintChip(parts, resolved.chips[first.role]) : paintColor(parts, resolved.colors[first.role]);
					}
					if (resolved.kind === "text") return paintColor(parts, resolved.colors[first.role]);
					return parts.map((p) => p.text).join("");
				};

				for (const w of widths) {
					const line = renderSegments(segments, {
						width: w,
						separator: sep,
						paint,
						visibleWidth,
						truncate: (text, limit) => truncateToWidth(text, limit, "…"),
					});
					const vw = visibleWidth(line);
					assert.ok(vw <= w, `overflow at width=${w} (${styleMode}/${appearance}/${iconSet}): visibleWidth=${vw}`);
					assert.ok(line.includes("1.05M"), `geminiPool must survive at width=${w} (${styleMode}/${iconSet})`);
				}
			}
		}
	}

	// Render hot-path latency check (<1ms/render)
	const resolved = resolveStyle("chips", "dark", "truecolor");
	const segments = buildSegments(input, { icons: iconsFor("nerd"), geminiPoolVisibility: "auto" });
	const paint = (parts: Part[], chip: boolean): string => {
		const first = parts[0];
		if (!first) return "";
		return resolved.kind === "chips" && chip
			? paintChip(parts, resolved.chips[first.role])
			: resolved.kind !== "theme"
				? paintColor(parts, resolved.colors[first.role])
				: parts.map((p) => p.text).join("");
	};

	const t0 = performance.now();
	for (let i = 0; i < 500; i++) {
		renderSegments(segments, {
			width: 120,
			separator: " ",
			paint,
			visibleWidth,
			truncate: (text, limit) => truncateToWidth(text, limit, "…"),
		});
	}
	const msPerRender = (performance.now() - t0) / 500;
	assert.ok(msPerRender < 1.0, `render hot-path too slow: ${msPerRender.toFixed(3)}ms/render`);
});
