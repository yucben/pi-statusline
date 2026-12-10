/**
 * pi-statusline — a compact, theme-aware status line for the pi coding agent.
 *
 * Replaces pi's footer with one line: model, thinking level, directory, git
 * branch and working-tree line counts, context usage, prompt cache hit rate,
 * generation throughput, and elapsed time. Colors come from the active pi theme,
 * so light, dark and system themes all work. Statuses other extensions publish
 * with ctx.ui.setStatus() are appended, so replacing the footer hides nothing.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { DEFAULTS, type StatuslineConfig, loadConfig } from "./src/config.ts";
import { ContextCache } from "./src/context.ts";
import {
	GeminiPoolTracker,
	fmtPoolTokens,
	formatGeminiPoolDetail,
} from "./src/gemini-pool.ts";
import { DiffStats } from "./src/git.ts";
import { iconsFor } from "./src/icons.ts";
import { paintChip, paintColor, resolveStyle, themeToken } from "./src/palette.ts";
import { renderSegments } from "./src/render.ts";
import { type SegmentInput, buildSegments } from "./src/segments.ts";
import { TpsMeter, classifyStreamDelta } from "./src/tps.ts";
import type { Part } from "./src/types.ts";
import { SessionUsageCache, sessionStartMs } from "./src/usage.ts";

/** Structural views of pi's theme and footer data, so no runtime import is needed. */
interface ThemeLike {
	fg(color: string, text: string): string;
	bold(text: string): string;
	appearance?: string;
	getColorMode?(): string;
}

interface FooterDataLike {
	getGitBranch(): string | null;
	getExtensionStatuses(): ReadonlyMap<string, string>;
	onBranchChange(callback: () => void): () => void;
}

/** Width helpers come from pi-tui, which is imported lazily so the module can be tested without it. */
export interface WidthTools {
	visibleWidth(text: string): number;
	truncateToWidth(text: string, width: number, ellipsis?: string): string;
}

export interface StatuslineOptions {
	/** Injected width helpers, for tests; the real host loads pi-tui. */
	width?: WidthTools;
	/** Injected Gemini Ultra pool tracker, for tests; defaults to Pi's agent directory. */
	geminiPool?: GeminiPoolTracker;
}

/** Streaming redraws are cheap but not free; 4 per second is plenty. */
const TPS_REDRAW_MS = 250;

export default function piStatusline(pi: ExtensionAPI, options: StatuslineOptions = {}): void {
	let width: WidthTools | null = options.width ?? null;

	async function ensureWidth(): Promise<WidthTools | null> {
		if (width) return width;
		try {
			const mod = await import("@earendil-works/pi-tui");
			width = { visibleWidth: mod.visibleWidth, truncateToWidth: mod.truncateToWidth };
		} catch {
			width = null; // the footer stays blank rather than breaking the host
		}
		return width;
	}

	// Pi binds getSettings() after calling extension factories. Resolve user settings
	// once at the first session_start so session switches keep live pool state and
	// manual /statusline toggles while /reload still creates a fresh factory instance.
	let configLoaded = false;
	let config: StatuslineConfig = DEFAULTS;
	let icons = iconsFor(config.icons);
	let diff = new DiffStats(config.gitTtlMs);
	let geminiPool = options.geminiPool ?? new GeminiPoolTracker({ config: config.geminiPool });

	function ensureConfig(): void {
		if (configLoaded) return;
		configLoaded = true;
		config = loadConfig(pi);
		icons = iconsFor(config.icons);
		diff = new DiffStats(config.gitTtlMs);
		geminiPool = options.geminiPool ?? new GeminiPoolTracker({ config: config.geminiPool });
		enabled = config.enabled;
	}
	const contextCache = new ContextCache();
	const usageCache = new SessionUsageCache();
	const tps = new TpsMeter();

	let ctx: ExtensionContext | null = null;
	let redraw: (() => void) | null = null;
	let ticker: ReturnType<typeof setInterval> | null = null;
	let enabled = config.enabled;
	let sessionKey: string | null = null;
	let startMs: number | null = null;
	let lastTpsRedraw = 0;

	function stopTicker(): void {
		if (ticker) clearInterval(ticker);
		ticker = null;
	}

	/** Git data is read in the background; a change triggers one more render. */
	function refreshGit(): void {
		const current = ctx;
		if (!current) return;
		void diff.refresh(current.cwd).then((changed) => {
			if (changed) redraw?.();
		});
	}

	/** Gemini pool session ledger is scanned asynchronously off the render hot path. */
	function refreshGeminiPool(): void {
		if (config.geminiPool.visibility === "off") return;
		void geminiPool.refresh().then((changed) => {
			if (changed) redraw?.();
		});
	}

	function paint(parts: Part[], chip: boolean, theme: ThemeLike, style: ReturnType<typeof resolveStyle>): string {
		const first = parts[0];
		if (!first) return "";
		if (style.kind === "chips") {
			return chip ? paintChip(parts, style.chips[first.role]) : paintColor(parts, style.colors[first.role]);
		}
		if (style.kind === "text") return paintColor(parts, style.colors[first.role]);
		return parts
			.map((part) => {
				const text = theme.fg(themeToken(part.role), part.text);
				return part.bold ? theme.bold(text) : text;
			})
			.join("");
	}

	function buildLine(columns: number, theme: ThemeLike, footerData: FooterDataLike): string {
		const current = ctx;
		const tools = width;
		if (!current || !tools) return "";

		const key = `${current.sessionManager.getSessionId()}:${current.cwd}`;
		if (key !== sessionKey) {
			sessionKey = key;
			startMs = null;
			contextCache.reset();
			usageCache.reset();
		}
		startMs ??= sessionStartMs(current.sessionManager.getEntries());

		const stats = diff.get(current.cwd);
		const branch = footerData.getGitBranch();
		const context = contextCache.get(current);
		const usage = usageCache.get(current);
		const style = resolveStyle(config.style, theme.appearance ?? "dark", theme.getColorMode?.() ?? "truecolor");
		const nowMs = Date.now();
		const input: SegmentInput = {
			cwd: current.cwd,
			providerId: current.model?.provider,
			modelId: current.model?.id,
			thinkingLevel: current.thinkingLevel,
			branch,
			// pi's branch watcher only reports inside a repository, so it settles the
			// first frame before the background git read has answered.
			repo: stats.repo || branch !== null,
			insertions: stats.insertions,
			deletions: stats.deletions,
			ahead: stats.ahead,
			behind: stats.behind,
			contextPercent: context?.percent ?? null,
			contextWindow: context?.contextWindow ?? current.model?.contextWindow ?? null,
			geminiPool: config.geminiPool.visibility === "off" ? null : geminiPool.snapshot(nowMs),
			cacheHitRate: usage.cacheHitRate,
			tokensPerSecond: tps.get().tps,
			tpsEstimated: tps.estimated,
			durationMs: startMs === null ? null : nowMs - startMs,
			nowMs,
			statuses: footerData.getExtensionStatuses(),
		};

		const segments = buildSegments(input, {
			order: config.segments,
			modelNames: config.modelNames,
			showStatuses: config.showStatuses,
			icons,
			contextBar: config.contextBar,
			geminiPoolVisibility: config.geminiPool.visibility,
		});

		return renderSegments(segments, {
			width: columns,
			separator: config.separator,
			paint: (parts, chip) => paint(parts, chip, theme, style),
			visibleWidth: tools.visibleWidth,
			truncate: (text, limit) => tools.truncateToWidth(text, limit, "…"),
		});
	}

	function install(current: ExtensionContext): void {
		ctx = current;
		if (!enabled || current.mode !== "tui" || !current.hasUI) return;

		current.ui.setFooter((tui, theme, footerData) => {
			footerStatuses = () => footerData.getExtensionStatuses();
			redraw = () => tui.requestRender();
			stopTicker();
			ticker = setInterval(() => {
				if (diff.isStale()) refreshGit();
				if (geminiPool.isStale()) refreshGeminiPool();
				tui.requestRender();
			}, config.tickMs);
			// Never keep a host (or a test runner) alive just for the clock.
			(ticker as { unref?: () => void }).unref?.();

			const offBranch = footerData.onBranchChange(() => {
				diff.invalidate();
				tui.requestRender();
			});

			return {
				dispose() {
					offBranch();
					stopTicker();
					redraw = null;
				},
				invalidate() {},
				render(width: number): string[] {
					return [buildLine(width, theme as ThemeLike, footerData as FooterDataLike)];
				},
			};
		});
	}

	pi.on("session_start", async (_event, current) => {
		ensureConfig();
		await ensureWidth();
		install(current);
		refreshGit();
		refreshGeminiPool();
	});

	pi.on("after_provider_response", (event, current) => {
		if (geminiPool.recordResponse(current.model?.provider, event.status, event.headers)) {
			redraw?.();
		}
	});

	// Throughput comes from content-bearing stream deltas (`*_delta` only):
	// lifecycle markers (`*_start`/`*_end`) are ignored, and silent server-side
	// reasoning or sub-300ms bursts fall back to an estimated turn window (`~`).
	pi.on("message_start", (event) => {
		const message = event.message as { role?: string } | undefined;
		if (message?.role === "assistant") tps.start();
	});

	pi.on("message_update", (event) => {
		const delta = classifyStreamDelta((event as { assistantMessageEvent?: unknown } | undefined)?.assistantMessageEvent);
		if (!delta) return;
		tps.delta(Date.now(), delta);
		const now = Date.now();
		if (now - lastTpsRedraw < TPS_REDRAW_MS) return;
		lastTpsRedraw = now;
		redraw?.();
	});

	pi.on("message_end", (event) => {
		const message = event.message as {
			role?: string;
			stopReason?: string;
			durationMs?: number;
			usage?: { output?: number; reasoning?: number };
		} | undefined;
		if (message?.role !== "assistant") return;
		contextCache.reset();
		const output = message.usage?.output;
		const failedEmpty = (message.stopReason === "error" || message.stopReason === "aborted") && !(typeof output === "number" && output > 0);
		if (!failedEmpty) {
			tps.finish(typeof output === "number" ? output : null, Date.now(), {
				reasoningTokens: typeof message.usage?.reasoning === "number" ? message.usage.reasoning : null,
				durationMs: typeof message.durationMs === "number" ? message.durationMs : null,
			});
		}
		if (geminiPool.recordAssistantMessage(message)) {
			refreshGeminiPool();
		}
		redraw?.();
	});

	// The working tree and token totals change with every turn; the elapsed-time
	// segment is refreshed by the ticker, which is why these only nudge a render.
	const onTurnOrSettle = () => {
		refreshGit();
		refreshGeminiPool();
		redraw?.();
	};
	pi.on("turn_end", onTurnOrSettle);
	pi.on("agent_settled", onTurnOrSettle);

	const onSelectionChange = (_event: unknown, current: ExtensionContext) => {
		ctx = current;
		contextCache.reset();
		if (geminiPool.isStale()) refreshGeminiPool();
		redraw?.();
	};
	pi.on("model_select", onSelectionChange);
	pi.on("thinking_level_select", onSelectionChange);

	const onContextChange = (_event: unknown, current: ExtensionContext) => {
		ctx = current;
		contextCache.reset();
		usageCache.reset();
		redraw?.();
	};
	pi.on("session_compact", onContextChange);
	pi.on("session_tree", onContextChange);

	/** `/statusline debug`: the raw numbers behind the footer, for when something looks off. */
	function debugText(current: ExtensionContext): string {
		const reading = tps.snapshot();
		const usage = usageCache.get(current);
		const context = contextCache.get(current);
		const stats = diff.get(current.cwd);
		const pool = geminiPool.snapshot();
		const tpsText = reading.tps === null ? "none" : `${reading.tps.toFixed(1)}t/s`;
		const poolState = pool.exhausted ? "exhausted" : pool.authError ? "auth-error" : pool.burstRetryUntil ? "burst-429" : "ok";
		const parts = [
			`style=${config.style}`,
			`icons=${config.icons}`,
			`tps=${tpsText} (${reading.source ?? "none"}, deltas=${reading.deltas})`,
			`cache=${usage.cacheHitRate === null ? "none" : `${Math.round(usage.cacheHitRate)}%`}`,
			`context=${context?.percent ?? "?"}%/${context?.contextWindow ?? "?"}`,
			`geminiPool=${fmtPoolTokens(pool.month.totalTokens)}(${pool.month.turns}t,${poolState})`,
			`git=${stats.repo ? `${stats.insertions}+/${stats.deletions}-` : "none"}`,
			`statuses=${footerStatuses().size}`,
		];
		return parts.join(" | ");
	}

	let footerStatuses: () => ReadonlyMap<string, string> = () => new Map();

	pi.registerCommand("statusline", {
		description: "Toggle the status line footer, or inspect details with 'pool' / 'debug'",
		handler: async (args, current) => {
			const cmd = args.trim();
			if (cmd === "debug") {
				current.ui.notify(debugText(current as ExtensionContext), "info");
				return;
			}
			if (cmd === "pool") {
				await geminiPool.refresh();
				current.ui.notify(formatGeminiPoolDetail(geminiPool.snapshot()), "info");
				return;
			}
			enabled = !enabled;
			if (!enabled) {
				stopTicker();
				redraw = null;
				current.ui.setFooter(undefined);
				current.ui.notify("statusline off: built-in footer restored", "info");
				return;
			}
			install(current as ExtensionContext);
			current.ui.notify("statusline on", "info");
		},
	});
}
