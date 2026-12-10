import assert from "node:assert/strict";
import { test } from "node:test";

import { iconsFor } from "../src/icons.ts";
import { renderSegments } from "../src/render.ts";
import { buildSegments, type SegmentInput } from "../src/segments.ts";
import type { Segment } from "../src/types.ts";

const input: SegmentInput = {
	cwd: "/project/a-directory-that-takes-most-of-the-terminal",
	modelId: "vendor/chat-model", thinkingLevel: "high",
	branch: "feat/a-long-branch-name-with-many-details", repo: true,
	insertions: 12, deletions: 3, ahead: 2, behind: 1,
	contextPercent: 75, contextWindow: 200_000, cacheHitRate: 100,
	tokensPerSecond: 42.4, durationMs: 3_720_000, statuses: new Map([["jobs", "2 jobs"]]),
};

function sample(): Segment[] {
	const segments = buildSegments(input, { icons: iconsFor("none"), contextBar: true });
	segments.push({ id: "geminiPool", parts: [{ text: "0% 3d4h", role: "error" }], optional: false, priority: 100 });
	return segments;
}

// ASCII fixtures isolate layout policy; the host-width script covers ANSI and wide glyphs.
function render(segments: Segment[], width: number): string {
	return renderSegments(segments, {
		width, separator: " | ", paint: (parts) => parts.map(p => p.text).join(""),
		visibleWidth: text => text.length,
		truncate: (text, limit) => text.length <= limit ? text : text.slice(0, Math.max(0, limit - 1)) + "…",
	});
}

test("long labels cannot push context and the pool alert off a narrow footer", () => {
	for (const width of [40, 60, 80, 100, 120]) {
		const line = render(sample(), width);
		assert.ok(line.length <= width, `${width}: ${line}`);
		assert.ok(line.includes("75%/200k"), `${width}: context missing`);
		assert.ok(line.includes("0% 3d4h"), `${width}: alert missing`);
	}
	assert.match(render(sample(), 60), /feat\//, "retain branch identity while shortening its label");
	assert.match(render(sample(), 60), /…/);
});

test("compacting details can keep all facts without dropping a segment", () => {
	const segments = buildSegments({ ...input, branch: "main", ahead: 20, behind: 10 }, {
		icons: iconsFor("none"), order: ["model", "git", "context"], contextBar: true,
	});
	const full = render(segments, 200);
	const line = render(segments, full.length - 10);
	assert.match(line, /chat-model/);
	assert.match(line, /main/);
	assert.match(line, /75%\/200k/);
	assert.doesNotMatch(line, /…/);
});

test("resizing restores all details and keeps the configured order without mutating segments", () => {
	const segments = sample().reverse();
	const before = structuredClone(segments);
	const full = render(segments, 500);
	assert.match(full, /↑2/);
	assert.match(full, /█/);
	const narrow = render(segments, 60);
	assert.ok(narrow.startsWith("0% 3d4h"));
	assert.ok(narrow.indexOf("75%/200k") < narrow.indexOf("chat-model"));
	assert.equal(render(segments, 500), full);
	assert.deepEqual(segments, before);
});

test("at extreme widths a trailing alert survives before ordinary labels", () => {
	assert.equal(render(sample(), 10), "0% 3d4h");
	assert.equal(render(sample(), 0), "");
	assert.equal(render([], 60), "");
});

test("removing a branch returns spare columns to the shortened model label", () => {
	const segments: Segment[] = [
		{ id: "model", parts: [{ text: "a-very-long-model-name-xyz", role: "accent" }], optional: false, priority: 80, minWidth: 12 },
		{ id: "git", parts: [{ text: "feature/very-long-branch", role: "vcs" }], optional: true, priority: 60, minWidth: 10 },
		{ id: "context", parts: [{ text: "75%/200k", role: "warning" }], optional: false, priority: 90 },
		{ id: "geminiPool", parts: [{ text: "0% 3d4h", role: "error" }], optional: false, priority: 100 },
	];
	const line = render(segments, 45);
	assert.equal(line, "a-very-long-model-name-… | 75%/200k | 0% 3d4h");
	assert.equal(line.length, 45);
});

test("a line of only optional segments still keeps and truncates the last one", () => {
	const dirOnly = buildSegments(input, { icons: iconsFor("none"), order: ["dir"] });
	assert.equal(render(dirOnly, 10), "a-directo…");
	const thinkingAndDir = buildSegments(input, { icons: iconsFor("none"), order: ["thinking", "dir"] });
	assert.equal(render(thinkingAndDir, 5), "a-di…");
});

test("missing context and pool data do not reserve empty space", () => {
	const segments = buildSegments({ ...input, contextPercent: null }, { icons: iconsFor("none") });
	assert.doesNotMatch(render(segments, 60), /200k|0%|\|\s*\|/);
	assert.match(render(segments, 60), /chat-model/);
});
