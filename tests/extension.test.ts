/**
 * Integration tests for the extension wiring: no pi, no pi-tui, no terminal.
 *
 * Everything that broke so far broke here rather than in the pure modules — a bad
 * glyph, a footer that was not replaced, a segment that never received data. These
 * tests drive the real entry point through a fake host and read the rendered line.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import piStatusline, { type WidthTools } from "../index.ts";
import { GeminiPoolTracker } from "../src/gemini-pool.ts";
import type { ContextUsage } from "../src/context.ts";

/** Strips the fake theme's `<role>…` markers, which are not display width. */
const strip = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "").replace(/<\/?[a-z]+>/g, "");

/** Width handling as pi-tui does it, minus the ANSI maths these tests do not exercise. */
const width: WidthTools = {
	visibleWidth: (text) => strip(text).length,
	truncateToWidth: (text, limit, ellipsis = "") => {
		const plain = strip(text);
		return plain.length <= limit ? text : plain.slice(0, Math.max(0, limit - ellipsis.length)) + ellipsis;
	},
};

/** The line without color markers, for assertions about text. */
const plain = strip;

const theme = {
	fg: (role: string, text: string) => `<${role}>${text}`,
	bold: (text: string) => `*${text}*`,
	appearance: "light",
	// 256-color terminals fall back to theme tokens, which keeps the assertions readable.
	getColorMode: () => "256",
};

function fakeHost(settings: Record<string, unknown> = {}, mode = "tui") {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const notifications: string[] = [];
	const footers: unknown[] = [];

	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, options);
		},
		getSettings: () => settings,
	};

	const ctx = {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		cwd: "/tmp/pi-statusline-test",
		model: { provider: "openai", id: "provider/chat-model", contextWindow: 1_000_000 },
		thinkingLevel: "max",
		getContextUsage: (): ContextUsage => ({ tokens: 230_000, contextWindow: 1_000_000, percent: 23 }),
		sessionManager: {
			getSessionId: () => "session-1",
			getEntries: () => [{ type: "message", timestamp: new Date(Date.now() - 3_600_000).toISOString() }],
			getBranch: () => [],
			getLeafId: () => "leaf-1",
		},
		ui: {
			setFooter(factory: unknown) {
				footers.push(factory);
			},
			notify(text: string) {
				notifications.push(text);
			},
		},
	};

	const footerData = {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map([["bg", "2 jobs"]]),
		onBranchChange: () => () => {},
	};

	const tui = { requestRender() {} };

	async function emit(event: string, payload: unknown = {}) {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	}

	type Component = { render(width: number): string[]; dispose?(): void };

	/**
	 * Installs the footer through session_start and returns the component it registered.
	 * The component owns a 1s ticker, so the test registers its disposal.
	 */
	async function mount(t: { after(fn: () => void): void }) {
		await emit("session_start");
		const factory = footers.at(-1) as
			| ((tui: unknown, theme: unknown, data: unknown) => Component)
			| undefined;
		assert.ok(factory, "session_start did not install a footer");
		const component = factory(tui, theme, footerData);
		t.after(() => component.dispose?.());
		return component;
	}

	return { pi, ctx, commands, notifications, footers, emit, mount };
}

test("session_start replaces the footer with a rendered line", async (t) => {
	const host = fakeHost();
	piStatusline(host.pi as never, { width });

	const component = await host.mount(t);
	const line = component.render(120)[0] ?? "";

	assert.match(line, /<accent>chat-model/, "model name, in the accent role");
	assert.match(line, /<success>pi-statusline-test/, "directory basename, in the theme success token");
	assert.match(line, /23%\/1M/);
	assert.match(plain(line), / main /, "branch from the footer data, on the first frame");
	assert.match(plain(line), /max/, "thinking level");
});

test("the last few segments stay quiet and share one grey", async (t) => {
	const host = fakeHost();
	piStatusline(host.pi as never, { width });
	const line = (await host.mount(t)).render(160)[0] ?? "";

	// Duration and other extensions' statuses are plain dim text, no blocks.
	assert.match(plain(line), /1h/, "elapsed time");
	assert.match(plain(line), /2 jobs/, "statuses from other extensions");
	assert.doesNotMatch(line, /<accent>1h|<path>1h|<vcs>1h/);
});

test("streaming events ignore lifecycle markers and avoid burst spikes", async (t) => {
	const host = fakeHost();
	piStatusline(host.pi as never, { width });
	const component = await host.mount(t);

	assert.doesNotMatch(component.render(160)[0] ?? "", /t\/s/, "no rate before a turn finishes");

	// Lifecycle markers alone and a short silent-reasoning burst must not spike mid-stream or on finish.
	await host.emit("message_start", { message: { role: "assistant" } });
	await host.emit("message_update", { assistantMessageEvent: { type: "thinking_start" } });
	await host.emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "summary" } });
	await host.emit("message_update", { assistantMessageEvent: { type: "text_start" } });
	await host.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "ok" } });
	assert.doesNotMatch(plain(component.render(160)[0] ?? ""), /t\/s/, "short burst must not flash a live spike");
	await host.emit("message_update", { assistantMessageEvent: { type: "thinking_end" } });
	await host.emit("message_update", { assistantMessageEvent: { type: "text_end" } });
	await host.emit("message_end", {
		message: {
			role: "assistant",
			stopReason: "stop",
			durationMs: 9709,
			usage: { output: 67, reasoning: 60 },
		},
	});
	const line = plain(component.render(160)[0] ?? "");
	assert.match(line, /~6\.9t\/s/, `expected honest ~6.9t/s estimate, got: ${line}`);

	// An error turn with zero output leaves the previous reading untouched.
	await host.emit("message_start", { message: { role: "assistant" } });
	await host.emit("message_end", {
		message: { role: "assistant", stopReason: "error", durationMs: 50, usage: { output: 0 } },
	});
	assert.match(plain(component.render(160)[0] ?? ""), /~6\.9t\/s/);
});

test("a turn without stream updates is marked as an estimate", async (t) => {
	const host = fakeHost();
	piStatusline(host.pi as never, { width });
	const component = await host.mount(t);

	await host.emit("message_start", { message: { role: "assistant" } });
	await new Promise((resolve) => setTimeout(resolve, 15));
	await host.emit("message_end", { message: { role: "assistant", usage: { output: 30 } } });

	assert.match(component.render(160)[0] ?? "", /~[\d.]+t\/s/);
});

test("/statusline debug reports the counters behind the line", async (t) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-sl-ext-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const host = fakeHost();
	piStatusline(host.pi as never, { width, geminiPool: new GeminiPoolTracker({ agentDir: dir }) });
	await host.mount(t);

	await host.commands.get("statusline")?.handler("debug", host.ctx);

	const report = host.notifications.at(-1) ?? "";
	assert.match(report, /style=text/);
	assert.match(report, /icons=nerd/);
	assert.match(report, /tps=none/);
	assert.match(report, /context=23%\/1000000/);
	assert.match(report, /geminiPool=0\(0t,ok\)/);
	assert.match(report, /statuses=1/);
});

test("geminiPool tracks google-ai-ultra turns, 429 alerts, and provider switches", async (t) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-sl-pool-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const host = fakeHost();
	host.ctx.model = { provider: "google-ai-ultra", id: "gemini-4-neon", contextWindow: 1_048_576 };
	const tracker = new GeminiPoolTracker({ agentDir: dir });
	piStatusline(host.pi as never, { width, geminiPool: tracker });
	const component = await host.mount(t);

	// Normal google-ai-ultra turn updates pool immediately.
	await host.emit("message_end", {
		message: {
			role: "assistant",
			provider: "google-ai-ultra",
			model: "gemini-4-neon",
			usage: { input: 500_000, output: 20_000, cacheRead: 530_000, totalTokens: 1_050_000 },
		},
	});
	assert.match(plain(component.render(120)[0] ?? ""), /✦ 1\.05M/);

	// Switching to magpie hides normal Gemini pool in auto mode.
	host.ctx.model = { provider: "magpie", id: "group/plan-first-2", contextWindow: 200_000 };
	assert.doesNotMatch(plain(component.render(120)[0] ?? ""), /✦/);

	// Monthly exhaustion on google-ai-ultra stays visible even after switching to magpie.
	host.ctx.model = { provider: "google-ai-ultra", id: "gemini-4-neon", contextWindow: 1_048_576 };
	await host.emit("after_provider_response", { status: 429, headers: { "retry-after": "273600" } });
	assert.match(component.render(120)[0] ?? "", /<error>✦<error> <error>0% 3d4h/);

	host.ctx.model = { provider: "magpie", id: "group/plan-first-2", contextWindow: 200_000 };
	assert.match(plain(component.render(120)[0] ?? ""), /✦ 0% 3d4h/);

	// /statusline pool prints full breakdown.
	await host.commands.get("statusline")?.handler("pool", host.ctx);
	const detail = host.notifications.at(-1) ?? "";
	assert.match(detail, /EXHAUSTED/);
});

test("model selection, compaction and tree navigation immediately refresh context", async (t) => {
	const host = fakeHost({ statusline: { geminiPool: { visibility: "off" } } });
	piStatusline(host.pi as never, { width });
	const component = await host.mount(t);
	assert.match(plain(component.render(120)[0] ?? ""), /23%\/1M/);

	host.ctx.model = { provider: "other", id: "small-model", contextWindow: 200_000 };
	host.ctx.getContextUsage = () => ({ tokens: 150_000, contextWindow: 200_000, percent: 75 });
	await host.emit("model_select");
	assert.match(plain(component.render(120)[0] ?? ""), /75%\/200k/);

	host.ctx.getContextUsage = () => ({ tokens: null, contextWindow: 200_000, percent: null });
	await host.emit("session_compact");
	assert.doesNotMatch(plain(component.render(120)[0] ?? ""), /%\/200k/);

	host.ctx.getContextUsage = () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 });
	await host.emit("session_tree");
	assert.match(plain(component.render(120)[0] ?? ""), /10%\/200k/);

	// A virtual model can route to a different physical window without model_select.
	host.ctx.getContextUsage = () => ({ tokens: 40_000, contextWindow: 400_000, percent: 10 });
	await host.emit("message_end", { message: { role: "assistant", usage: { output: 10 } } });
	assert.match(plain(component.render(120)[0] ?? ""), /10%\/400k/);
});

test("/statusline toggles back to pi's footer and returns", async (t) => {
	const host = fakeHost();
	piStatusline(host.pi as never, { width });
	await host.mount(t);

	const command = host.commands.get("statusline");
	await command?.handler("", host.ctx);
	assert.equal(host.footers.at(-1), undefined, "the built-in footer is restored");
	assert.match(host.notifications.at(-1) ?? "", /statusline off/);

	await command?.handler("", host.ctx);
	assert.ok(typeof host.footers.at(-1) === "function", "the custom footer is installed again");
});

test("print mode never installs a footer", async (t) => {
	const host = fakeHost({}, "print");
	piStatusline(host.pi as never, { width });
	await host.emit("session_start");
	assert.equal(host.footers.length, 0);
});

test("settings are read after Pi binds its runtime, before installing the footer", async (t) => {
	const host = fakeHost({ statusline: { segments: ["model"], icons: "none", modelNames: { "provider/chat-model": "Configured model" } } });
	const getSettings = host.pi.getSettings;
	host.pi.getSettings = () => { throw new Error("Extension runtime not initialized"); };
	piStatusline(host.pi as never, { width });
	host.pi.getSettings = getSettings;
	const line = plain((await host.mount(t)).render(120)[0] ?? "");
	assert.equal(line, "Configured model");
});

test("a disabled setting is honored when the extension starts", async () => {
	const host = fakeHost({ statusline: { enabled: false, geminiPool: { visibility: "off" } } });
	const getSettings = host.pi.getSettings;
	host.pi.getSettings = () => { throw new Error("Extension runtime not initialized"); };
	piStatusline(host.pi as never, { width });
	host.pi.getSettings = getSettings;
	await host.emit("session_start");
	assert.equal(host.footers.length, 0);
});

test("theme style and non-truecolor terminals only ask for real theme tokens", async (t) => {
	const tokens = new Set(["accent", "text", "muted", "dim", "success", "error", "warning"]);
	for (const settings of [
		{ statusline: { style: "theme", geminiPool: { visibility: "off" } } },
		{ statusline: { style: "chips", geminiPool: { visibility: "off" } } },
	]) {
		const host = fakeHost(settings);
		const strict = {
			fg: (token: string, text: string) => {
				assert.ok(tokens.has(token), `theme has no token ${token}`);
				return `<${token}>${text}`;
			},
			bold: (text: string) => `*${text}*`,
			appearance: "dark",
			// 256-color terminals must use theme tokens rather than emit truecolor escapes.
			getColorMode: () => (settings.statusline.style === "chips" ? "256" : "truecolor"),
		};
		const factories: unknown[] = [];
		host.ctx.ui.setFooter = (factory: unknown) => factories.push(factory);
		piStatusline(host.pi as never, { width });
		await host.emit("session_start");
		const component = (factories.at(-1) as (tui: unknown, theme: unknown, data: unknown) => { render(w: number): string[] }) (
			{ requestRender() {} }, strict,
			{ getGitBranch: () => "main", getExtensionStatuses: () => new Map(), onBranchChange: () => () => {} },
		);
		t.after(() => (component as { dispose?(): void }).dispose?.());
		assert.match(plain(component.render(120)[0] ?? ""), /chat-model/);
	}
});

test("repeated session_start preserves live 429 alerts and manual /statusline off toggle", async (t) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-sl-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	});

	const host = fakeHost();
	host.ctx.model = { provider: "google-ai-ultra", id: "gemini-4-neon", contextWindow: 1_048_576 };
	// Do not inject options.geminiPool so this exercises the real tracker lifecycle.
	piStatusline(host.pi as never, { width });
	const component = await host.mount(t);

	// Trigger an in-memory burst 429 cooldown, then fire a second session_start.
	await host.emit("after_provider_response", { status: 429, headers: {} });
	assert.match(plain(component.render(120)[0] ?? ""), /✦ 429 \d+s/);

	await host.emit("session_start");
	const secondFactory = host.footers.at(-1) as ((tui: unknown, theme: unknown, data: unknown) => { render(w: number): string[]; dispose?(): void });
	const secondComponent = secondFactory({ requestRender() {} }, theme, {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map(),
		onBranchChange: () => () => {},
	});
	t.after(() => secondComponent.dispose?.());
	assert.match(plain(secondComponent.render(120)[0] ?? ""), /✦ 429 \d+s/, "burst 429 must survive session_start");

	// Turn the footer off manually, then fire session_start again: it must stay off.
	const footersBeforeOff = host.footers.length;
	await host.commands.get("statusline")?.handler("", host.ctx);
	assert.equal(host.footers.at(-1), undefined);
	const countAfterOff = host.footers.length;
	assert.ok(countAfterOff > footersBeforeOff);

	await host.emit("session_start");
	assert.equal(host.footers.length, countAfterOff, "session_start must not re-enable a manually toggled-off statusline");
});

test("settings drive segments, icons and separator", async (t) => {
	const host = fakeHost({
		statusline: { segments: ["dir", "model"], separator: " | ", icons: "none" },
	});
	piStatusline(host.pi as never, { width });
	const line = (await host.mount(t)).render(120)[0] ?? "";

	assert.match(line, /^<success>pi-statusline-test<dim> \| <accent>chat-model$/);
});
