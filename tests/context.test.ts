import assert from "node:assert/strict";
import { test } from "node:test";
import { ContextCache, type ContextSource, type ContextUsage } from "../src/context.ts";

function fixture() {
	let calls = 0;
	let leaf = "leaf";
	let usage: ContextUsage = { tokens: 50_000, contextWindow: 1_000_000, percent: 5 };
	const source: ContextSource = {
		model: { provider: "provider", id: "large", contextWindow: 1_000_000 },
		getContextUsage: () => { calls++; return usage; },
		sessionManager: { getLeafId: () => leaf },
	};
	return {
		source, calls: () => calls,
		setUsage(value: ContextUsage) { usage = value; },
		setLeaf(value: string) { leaf = value; },
	};
}

test("a selected model or window change invalidates context even on the same leaf", () => {
	const f = fixture();
	const cache = new ContextCache();
	assert.equal(cache.get(f.source)?.percent, 5);
	cache.get(f.source);
	assert.equal(f.calls(), 1, "ordinary frames reuse the cache");
	f.source.model = { provider: "provider", id: "small", contextWindow: 200_000 };
	f.setUsage({ tokens: 50_000, contextWindow: 200_000, percent: 25 });
	assert.equal(cache.get(f.source)?.percent, 25);
	assert.equal(cache.get(f.source)?.contextWindow, 200_000);
	f.source.model.contextWindow = 100_000;
	f.setUsage({ tokens: 50_000, contextWindow: 100_000, percent: 50 });
	assert.equal(cache.get(f.source)?.percent, 50);
	assert.equal(f.calls(), 3);
});

test("reset and leaf changes replace pre-compaction usage, including unknown readings", () => {
	const f = fixture();
	const cache = new ContextCache();
	cache.get(f.source);
	f.setUsage({ tokens: null, contextWindow: 1_000_000, percent: null });
	cache.reset();
	assert.equal(cache.get(f.source)?.percent, null);
	f.setUsage({ tokens: 20_000, contextWindow: 1_000_000, percent: 2 });
	f.setLeaf("after-compaction");
	assert.equal(cache.get(f.source)?.percent, 2);
	assert.equal(f.calls(), 3);
});
