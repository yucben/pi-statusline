#!/usr/bin/env node
/** Host-width replay, outside the dependency-free unit suite.
 * PI_TUI_MODULE=/absolute/path/to/pi-tui/dist/index.js node scripts/check-layout.mjs
 * Optional BASELINE_DIR points to a checkout of the pre-change extension.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { buildSegments } from "../src/segments.ts";
import { renderSegments } from "../src/render.ts";
import { iconsFor } from "../src/icons.ts";
import { emptyPoolTotals, resolvePoolDisplay } from "../src/gemini-pool.ts";
import { defaultSeparator, paintChip, paintColor, resolveStyle } from "../src/palette.ts";

const { visibleWidth, truncateToWidth } = await import(process.env.PI_TUI_MODULE
	? pathToFileURL(resolve(process.env.PI_TUI_MODULE)).href : "@earendil-works/pi-tui");
const baseline = process.env.BASELINE_DIR ? {
	build: (await import(pathToFileURL(resolve(process.env.BASELINE_DIR, "src/segments.ts")).href)).buildSegments,
	render: (await import(pathToFileURL(resolve(process.env.BASELINE_DIR, "src/render.ts")).href)).renderSegments,
} : null;
const nowMs = Date.UTC(2026, 11, 10, 12);
const pool = {
	source: "local-ledger", month: { ...emptyPoolTotals(), totalTokens: 3_290_000 }, today: emptyPoolTotals(),
	byModel: {}, burstRetryUntil: null, exhausted: false, exhaustedResetAt: null, authError: false,
	oauthRemainingMs: null, lastErrorCategory: null, monthlyBudgetTokens: null, updatedAt: nowMs,
};
const states = {
	normal: {}, exhausted: { exhausted: true, exhaustedResetAt: nowMs + 273_600_000 },
	burst: { burstRetryUntil: nowMs + 30_000 }, auth: { authError: true },
	expired: { exhausted: true, exhaustedResetAt: nowMs },
};
const sample = {
	cwd: "/project/一个非常长的中文项目名称", providerId: "google-ai-ultra",
	modelId: "vendor/chat-model", thinkingLevel: "high", branch: "feat/一个非常长的分支名称-with-details",
	repo: true, insertions: 12, deletions: 3, ahead: 2, behind: 1, contextPercent: 75,
	contextWindow: 200_000, cacheHitRate: 25, tokensPerSecond: 42.4, durationMs: 3_720_000,
	statuses: new Map([["jobs", "2 jobs"]]), nowMs,
};
const counts = { cases: 0, baselineLostPool: 0, baselineLostContext: 0 };
const timings = [];
for (const icons of ["nerd", "emoji", "none"]) for (const kind of ["chips", "text", "theme"])
for (const appearance of ["dark", "light"]) for (const [state, changes] of Object.entries(states))
for (const width of [60, 80, 100, 120]) {
	const input = { ...sample, geminiPool: { ...pool, ...changes } };
	const segmentOptions = { icons: iconsFor(icons), contextBar: true,
		modelNames: { "vendor/chat-model": "Gemini Ultra 模型名称用于窄屏验证" } };
	const style = resolveStyle(kind, appearance, "truecolor");
	const options = {
		width, separator: defaultSeparator(kind), visibleWidth,
		truncate: (text, limit) => truncateToWidth(text, limit, "…"),
		paint: (parts, chip) => style.kind === "theme" ? parts.map(p => p.text).join("")
			: style.kind === "chips" && chip ? paintChip(parts, style.chips[parts[0].role])
			: paintColor(parts, style.colors[parts[0].role]),
	};
	const expectedPool = resolvePoolDisplay(input.geminiPool, { provider: input.providerId, visibility: "auto", nowMs }).text;
	const segments = buildSegments(input, segmentOptions);
	const start = performance.now();
	const line = renderSegments(segments, options);
	timings.push(performance.now() - start);
	const plain = stripVTControlCharacters(line);
	assert.ok(visibleWidth(line) <= width, `overflow: ${icons}/${kind}/${width}`);
	assert.ok(plain.includes(expectedPool), `lost ${state}: ${plain}`);
	assert.ok(plain.includes("75%/200k"), `lost context: ${plain}`);
	// Exercise consecutive resizes using the same input objects.
	assert.equal(renderSegments(segments, options), line);
	assert.equal(renderSegments(segments, { ...options, width: 500 }).includes("2 jobs"), true);
	if (baseline) {
		const before = stripVTControlCharacters(baseline.render(baseline.build(input, segmentOptions), options));
		counts.baselineLostPool += Number(!before.includes(expectedPool));
		counts.baselineLostContext += Number(!before.includes("75%/200k"));
		if (icons === "nerd" && kind === "chips" && appearance === "dark" && state === "exhausted")
			console.log(JSON.stringify({ width, before, after: plain, columns: visibleWidth(line) }));
	}
	counts.cases++;
}
// Switching provider hides ordinary pool usage; active alerts remain visible.
for (const changes of [{}, { authError: true }, { exhausted: true }]) {
	const segments = buildSegments({ ...sample, providerId: "other", geminiPool: { ...pool, ...changes } });
	assert.equal(segments.some(s => s.id === "geminiPool"), Boolean(changes.authError || changes.exhausted));
}
assert.ok(!buildSegments({ ...sample, contextPercent: null }).some(s => s.id === "context"));
timings.sort((a, b) => a - b);
console.log(JSON.stringify({ ...counts, overflow: 0, lostPool: 0, lostContext: 0,
	renderMedianMs: timings[Math.floor(timings.length / 2)], renderP95Ms: timings[Math.floor(timings.length * .95)] }, null, 2));
