import assert from "node:assert/strict";
import { test } from "node:test";

import { TpsMeter, classifyStreamDelta, fmtTps } from "../src/tps.ts";

test("measures throughput between the first and last delta", () => {
	const meter = new TpsMeter();
	meter.start(1000);
	meter.delta(1400); // first delta, TTFT 400ms
	meter.delta(1600);
	meter.delta(2600); // 1.2s of generation
	meter.finish(60, 2600); // provider says 60 output tokens
	// 60 tokens over (2600 - 1400) ms = 1.2 s
	assert.equal(meter.get().tps, 50);
	assert.equal(meter.get().ttftMs, 400);
	assert.equal(meter.get().source, "deltas");
});

test("a single delta reports no live rate yet and falls back to the turn window on finish", () => {
	const meter = new TpsMeter();
	meter.start(0);
	assert.equal(meter.delta(200).tps, null, "no live rate from a single delta");
	meter.finish(10, 200);
	assert.equal(meter.get().tps, 50);
	assert.equal(meter.get().source, "window");
	assert.equal(meter.estimated, true);

	// Zero-duration finish keeps the previous reading rather than dividing by zero.
	meter.start(500);
	meter.delta(500);
	meter.finish(10, 500);
	assert.equal(meter.get().tps, 50);

	meter.start(0);
	meter.delta(100);
	meter.delta(1100);
	meter.finish(20, 1100);
	assert.equal(meter.get().tps, 20);
	assert.equal(meter.get().source, "deltas");
});

test("without any stream delta the whole message window is used, and marked", () => {
	const meter = new TpsMeter();
	meter.start(1000);
	meter.finish(80, 3000); // no message_update at all
	assert.equal(meter.get().tps, 40); // 80 tokens over 2s
	assert.equal(meter.get().ttftMs, null);
	assert.equal(meter.get().source, "window");
	assert.equal(meter.estimated, true);
});

test("generation ends at the last delta, not at message_end", () => {
	const meter = new TpsMeter();
	meter.start(0);
	meter.delta(1000);
	meter.delta(2000); // 1s of generation
	meter.finish(60, 5000); // stream teardown takes another 3s
	assert.equal(meter.get().tps, 60); // 60 tokens over 1s, not 5s
	assert.equal(meter.get().source, "deltas");
});

test("without usage the delta count is the fallback", () => {
	const meter = new TpsMeter();
	meter.start(0);
	meter.delta(100);
	meter.delta(600);
	meter.delta(1100);
	meter.finish(null, 1100);
	// 3 deltas over 1s
	assert.equal(meter.get().tps, 3);
});

test("classifyStreamDelta accepts only content-bearing deltas and ignores lifecycle markers", () => {
	assert.deepEqual(classifyStreamDelta({ type: "text_delta", delta: "hello" }), { kind: "text", chars: 5 });
	assert.deepEqual(classifyStreamDelta({ type: "thinking_delta", delta: "hmm" }), { kind: "thinking", chars: 3 });
	assert.deepEqual(classifyStreamDelta({ type: "toolcall_delta", delta: "{\"a\":1}" }), { kind: "toolcall", chars: 7 });
	for (const ignored of ["text_start", "text_end", "thinking_start", "thinking_end", "toolcall_start", "toolcall_end", "done", "error"]) {
		assert.equal(classifyStreamDelta({ type: ignored }), null, `${ignored} must not count as a delta`);
	}
	assert.equal(classifyStreamDelta(undefined), null);
	assert.equal(classifyStreamDelta({}), null);
});

test("live streaming waits for warm-up instead of flashing burst spikes", () => {
	const meter = new TpsMeter();
	meter.start(0);
	// Rapid initial packet burst: 6 deltas in 2ms must not flash thousands of t/s.
	for (const [t, chars] of [[1, 3], [1.1, 4], [1.5, 5], [2, 6], [2.2, 4], [3, 5]] as const) {
		assert.equal(meter.delta(t, { kind: "text", chars }).tps, null);
	}
	// Once 500ms have elapsed, live rate reflects character throughput calmly.
	const live = meter.delta(601, { kind: "text", chars: 20 });
	assert.ok(live.tps !== null && live.tps > 15 && live.tps < 30, `unexpected live tps: ${live.tps}`);
});

test("silent server-side reasoning followed by a short burst degrades to turn window (~) instead of spiking", () => {
	// Grounded in a captured reasoning turn: 6.55s silent think + 6.6ms burst, out=67, reasoning=60.
	const meter = new TpsMeter();
	meter.start(0);
	meter.delta(6553.99, { kind: "thinking", chars: 26 });
	meter.delta(6560.55, { kind: "text", chars: 3 });
	const res = meter.finish(67, 6669.88, { reasoningTokens: 60, durationMs: 9709 });
	assert.equal(res.source, "window");
	assert.equal(meter.estimated, true);
	assert.ok(res.tps !== null && res.tps > 9 && res.tps < 12, `expected ~10t/s, got ${res.tps}`);
});

test("silent reasoning followed by a >=300ms tool-call burst still aligns the denominator (~)", () => {
	// Grounded in a captured reasoning tool-call turn: 14.75s silent think + 400ms 5-tool-call burst, out=564, reasoning=336.
	const meter = new TpsMeter();
	meter.start(0);
	meter.delta(14750.5, { kind: "thinking", chars: 64 });
	for (let i = 0; i < 15; i++) {
		meter.delta(14801 + i * 25, { kind: "toolcall", chars: 39 });
	}
	const res = meter.finish(564, 15300, { reasoningTokens: 336, durationMs: 18302 });
	assert.equal(res.source, "window");
	assert.equal(meter.estimated, true);
	assert.ok(res.tps !== null && res.tps > 30 && res.tps < 45, `expected ~37t/s, got ${res.tps}`);
});

test("proxy-buffered non-reasoning burst under 300ms falls back to durationMs (~)", () => {
	const meter = new TpsMeter();
	meter.start(0);
	for (let i = 0; i < 12; i++) {
		meter.delta(2351 + i * 3, { kind: "text", chars: 40 });
	}
	const res = meter.finish(120, 2400, { reasoningTokens: 0, durationMs: 2800 });
	assert.equal(res.source, "window");
	assert.equal(meter.estimated, true);
	assert.ok(res.tps !== null && Math.abs(res.tps - 120 / 2.8) < 0.1);
});

test("live-streamed reasoning and genuinely fast sustained streams preserve full measured t/s", () => {
	// Grounded in a captured live-streamed reasoning turn: 1203 reasoning tokens streamed live + 292 text over 5.74s.
	const meter = new TpsMeter();
	meter.start(0);
	for (let i = 0; i < 17; i++) {
		meter.delta(1 + i * 235, { kind: "thinking", chars: 240 });
	}
	for (let i = 0; i < 50; i++) {
		meter.delta(4000 + i * 35, { kind: "text", chars: 22 });
	}
	const fast = meter.finish(1495, 5769, { reasoningTokens: 1203, durationMs: 6631 });
	assert.equal(fast.source, "deltas");
	assert.equal(meter.estimated, false);
	assert.ok(fast.tps !== null && fast.tps > 250 && fast.tps < 270, `expected ~260t/s, got ${fast.tps}`);

	// Sustained 320 t/s non-reasoning stream is never artificially capped.
	meter.start(0);
	for (let i = 0; i < 150; i++) {
		meter.delta(400 + i * 20, { kind: "text", chars: 26 });
	}
	const rapid = meter.finish(960, 3450, { reasoningTokens: 0, durationMs: 3900 });
	assert.equal(rapid.source, "deltas");
	assert.ok(rapid.tps !== null && rapid.tps > 315 && rapid.tps < 330, `expected ~322t/s, got ${rapid.tps}`);
});

test("minor unstreamed reasoning before a long visible stream does not inflate the decode rate", () => {
	// Grounded in a long stream preceded by a short silent reasoning phase: out=318, reasoning=34, 9.25s visible stream.
	const meter = new TpsMeter();
	meter.start(0);
	meter.delta(4457, { kind: "text", chars: 10 });
	meter.delta(9000, { kind: "text", chars: 500 });
	meter.delta(13704, { kind: "text", chars: 600 });
	const res = meter.finish(318, 13817, { reasoningTokens: 34, durationMs: 16855 });
	assert.equal(res.source, "deltas");
	assert.ok(res.tps !== null && Math.abs(res.tps - 284 / 9.247) < 0.2, `expected ~30.7t/s, got ${res.tps}`);
});

test("zero-output turn preserves the previous throughput reading", () => {
	const meter = new TpsMeter();
	meter.start(0);
	meter.delta(100);
	meter.delta(1100);
	meter.finish(40, 1100);
	assert.equal(meter.get().tps, 40);

	meter.start(2000);
	meter.finish(0, 2500);
	assert.equal(meter.get().tps, 40);
});

test("fmtTps keeps one decimal only below 100", () => {
	assert.equal(fmtTps(null), null);
	assert.equal(fmtTps(0), null);
	assert.equal(fmtTps(9.42), "9.4t/s");
	assert.equal(fmtTps(42.0), "42t/s");
	assert.equal(fmtTps(128.6), "129t/s");
});
