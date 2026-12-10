/**
 * Google AI Ultra (`google-ai-ultra`) shared monthly quota pool tracker.
 *
 * Google's third-party coding-agent pilot (https://ai.dev/connect#faq-quota-meter)
 * does not currently expose a remaining-quota API or rate-limit headers on normal
 * responses ("A usage meter is coming soon"). This module therefore combines:
 *
 *  1. An async, mtime+size incrementally cached ledger over Pi's session JSONL
 *     files for all four shared models under `provider === "google-ai-ultra"`,
 *     with cross-file turn deduplication so forked sessions are never double-counted.
 *  2. A live `after_provider_response` / `message_end` state machine that captures
 *     HTTP 429 burst cooldowns (`Retry-After < 300s`), monthly pool exhaustion
 *     (`Retry-After >= 300s` or allowance error text) with persisted reset ETA,
 *     and HTTP 401 / auth failures.
 *  3. Passive, read-only observation of `auth.json` (SHA-256 fingerprint of the
 *     refresh token only — never mutating, refreshing, or storing credentials)
 *     to surface <24h warnings for Google's 7-day OAuth grant lifetime.
 *
 * The `PoolDataSource` interface isolates data collection from rendering so an
 * official Google usage-meter adapter can replace the local ledger without
 * changing the statusline UI.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { fmtDuration, fmtPercent } from "./format.ts";
import type { Role } from "./types.ts";

export const GOOGLE_AI_ULTRA_PROVIDER = "google-ai-ultra";

export const GOOGLE_AI_ULTRA_MODELS = [
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-4-carbon",
	"gemini-3.5-flash-lite",
] as const;

/** Matches `@earendil-works/pi-ai` (`google-interactions-errors.ts`): >=300s Retry-After is a pool reset, not burst. */
export const MIN_RESET_SECONDS = 300;
export const DEFAULT_BURST_RETRY_SECONDS = 30;
export const OAUTH_GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const OAUTH_WARN_BEFORE_MS = 24 * 60 * 60 * 1000;

export type GeminiPoolVisibility = "auto" | "always" | "off";
export type PoolErrorCategory = "allowance-exhausted" | "auth-expired" | "burst-429";

export interface GeminiPoolConfig {
	visibility: GeminiPoolVisibility;
	/** Optional user-defined reference budget in tokens/month (never presented as an official Google cap). */
	monthlyBudgetTokens: number | null;
	/** How long a background session-ledger scan stays fresh. */
	refreshTtlMs: number;
}

export const DEFAULT_GEMINI_POOL_CONFIG: GeminiPoolConfig = {
	visibility: "auto",
	monthlyBudgetTokens: null,
	refreshTtlMs: 15_000,
};

export interface PoolUsageTotals {
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	reasoning: number;
	totalTokens: number;
}

export interface ModelPoolUsage {
	turns: number;
	totalTokens: number;
}

export interface UltraTurnRecord {
	dedupeKey: string;
	timestampMs: number;
	model: string;
	input: number;
	output: number;
	cacheRead: number;
	reasoning: number;
	totalTokens: number;
}

export interface GeminiPoolSnapshot {
	source: "local-ledger" | "official-meter";
	month: PoolUsageTotals;
	today: PoolUsageTotals;
	byModel: Record<string, ModelPoolUsage>;
	burstRetryUntil: number | null;
	exhausted: boolean;
	exhaustedResetAt: number | null;
	authError: boolean;
	oauthRemainingMs: number | null;
	lastErrorCategory: PoolErrorCategory | null;
	monthlyBudgetTokens: number | null;
	updatedAt: number | null;
}

export interface PoolDataSource {
	readonly kind: "local-ledger" | "official-meter";
	isStale(nowMs?: number): boolean;
	refresh(nowMs?: number): Promise<boolean>;
	snapshot(nowMs?: number): GeminiPoolSnapshot;
}

export interface PoolDisplay {
	text: string;
	role: Role;
	urgent: boolean;
}

interface PersistedState {
	version: 1;
	exhausted: boolean;
	exhaustedResetAt: number | null;
	exhaustedDetectedAt: number | null;
	authError: boolean;
	/** Sanitized category only — raw upstream error text is never persisted to disk. */
	lastErrorCategory: PoolErrorCategory | null;
	refreshHash: string | null;
	tokenFirstSeenAt: number | null;
}

interface CachedFileRecords {
	mtimeMs: number;
	size: number;
	monthKey: string;
	records: UltraTurnRecord[];
}

export interface GeminiPoolTrackerOptions {
	agentDir?: string;
	sessionsDir?: string;
	authPath?: string;
	statePath?: string;
	config?: Partial<GeminiPoolConfig>;
	now?: () => number;
}

export function emptyPoolTotals(): PoolUsageTotals {
	return { turns: 0, input: 0, output: 0, cacheRead: 0, reasoning: 0, totalTokens: 0 };
}

function addRecordToTotals(target: PoolUsageTotals, rec: UltraTurnRecord): void {
	target.turns += 1;
	target.input += rec.input;
	target.output += rec.output;
	target.cacheRead += rec.cacheRead;
	target.reasoning += rec.reasoning;
	target.totalTokens += rec.totalTokens;
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

function localDayStartMs(nowMs: number): number {
	const d = new Date(nowMs);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function localMonthStartMs(nowMs: number): number {
	const d = new Date(nowMs);
	return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function calendarKeys(nowMs: number): { monthKey: string; dayKey: string; monthStartMs: number; dayStartMs: number } {
	const d = new Date(nowMs);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return {
		monthKey: `${y}-${m}`,
		dayKey: `${y}-${m}-${day}`,
		monthStartMs: localMonthStartMs(nowMs),
		dayStartMs: localDayStartMs(nowMs),
	};
}

/** Case-insensitive `Retry-After` header parser supporting both delta-seconds and HTTP-date. */
export function parseRetryAfterSeconds(headers: Record<string, string> | undefined, nowMs = Date.now()): number | null {
	if (!headers) return null;
	let raw: string | undefined;
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === "retry-after") {
			raw = v;
			break;
		}
	}
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const seconds = Number(trimmed);
		return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
	}
	const parsedDate = Date.parse(trimmed);
	if (Number.isFinite(parsedDate)) {
		return Math.max(0, Math.ceil((parsedDate - nowMs) / 1000));
	}
	return null;
}

/** Extracts a reset duration from Google/Pi error text (e.g. "Resets in 3d 4h", "retry in 45s"). */
export function parseResetDurationMs(text: string): number | null {
	const match = /(?:resets?|retry)\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text);
	if (!match?.[1]) return null;
	let totalSeconds = 0;
	for (const part of match[1].matchAll(/(\d+)\s*([dhms])/gi)) {
		const value = Number(part[1]);
		const unit = part[2]?.toLowerCase();
		if (!Number.isFinite(value)) continue;
		if (unit === "d") totalSeconds += value * 86_400;
		else if (unit === "h") totalSeconds += value * 3_600;
		else if (unit === "m") totalSeconds += value * 60;
		else if (unit === "s") totalSeconds += value;
	}
	return totalSeconds > 0 ? totalSeconds * 1000 : null;
}

const ALLOWANCE_RE =
	/reached (?:your monthly|today's) .*?(?:allowance|limit)|monthly google ai ultra allowance reached|quota exceeded|rate limit exceeded(?: for model \S+)? \((?:limit: \d+ )?(?:tokens|requests|usage|allowance) per (?:month|day)\)/i;
const AUTH_RE = /sign-in is no longer valid|run \/login|insufficient authentication scopes|\b401\b/i;
const BURST_RE = /\b429\b|rate limit|too many requests/i;

export function classifyUltraErrorText(text: string): "allowance" | "auth" | "burst" | "other" {
	if (ALLOWANCE_RE.test(text)) return "allowance";
	if (AUTH_RE.test(text)) return "auth";
	if (BURST_RE.test(text)) return "burst";
	return "other";
}

/**
 * Compact token formatter tuned for a live monthly pool counter:
 * keeps two decimals under 10M (`1.05M`) so per-turn progress is visible
 * without adding clutter, while staying <= 6 chars wide.
 */
export function fmtPoolTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1_000) return String(Math.round(n));
	if (n < 10_000) return `${trimTrailingZeros((n / 1_000).toFixed(1))}k`;
	if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
	if (n < 10_000_000) return `${trimTrailingZeros((n / 1_000_000).toFixed(2))}M`;
	if (n < 1_000_000_000) return `${trimTrailingZeros((n / 1_000_000).toFixed(1))}M`;
	return `${trimTrailingZeros((n / 1_000_000_000).toFixed(2))}B`;
}

function trimTrailingZeros(value: string): string {
	return value.replace(/\.?0+$/, "");
}

function hashToken(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * Builds a deterministic key for a billed assistant turn so forked session copies
 * and live optimistic `message_end` updates reconcile to the exact same turn.
 */
export function buildTurnDedupeKey(
	message: Record<string, unknown>,
	timestampMs: number,
	model: string,
	input: number,
	output: number,
	cacheRead: number,
	totalTokens: number,
	entryId?: string,
): string {
	const responseId = typeof message.responseId === "string" && message.responseId ? message.responseId : null;
	if (responseId) return `resp:${responseId}`;
	// Timestamp + model + exact usage tuple matches both in-memory `message_end` and flushed JSONL entries,
	// and stays identical across forked session files (even if a fork assigns new entry IDs).
	const msgTs = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : timestampMs;
	if (Number.isFinite(msgTs) && msgTs > 0) {
		return `turn:${msgTs}|${model}|${input}|${output}|${cacheRead}|${totalTokens}`;
	}
	if (entryId) return `entry:${entryId}`;
	return `anon:${model}|${input}|${output}|${cacheRead}|${totalTokens}`;
}

/** Parse one JSONL session file's text into individual `google-ai-ultra` turn records from `monthStartMs` onward. */
export function parseUltraSessionRecords(text: string, monthStartMs: number): UltraTurnRecord[] {
	const records: UltraTurnRecord[] = [];

	for (const line of text.split("\n")) {
		if (!line || !line.includes(GOOGLE_AI_ULTRA_PROVIDER)) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message as Record<string, unknown> | undefined;
		if (!message || message.role !== "assistant") continue;
		if (message.provider !== GOOGLE_AI_ULTRA_PROVIDER) continue;
		const usage = message.usage as Record<string, unknown> | undefined;
		if (!usage) continue;

		const tsFromEntry = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
		const tsFromMsg = typeof message.timestamp === "number" ? message.timestamp : NaN;
		const ts = Number.isFinite(tsFromMsg) ? tsFromMsg : tsFromEntry;
		if (Number.isFinite(ts) && ts < monthStartMs) continue;

		const input = num(usage.input);
		const output = num(usage.output);
		const cacheRead = num(usage.cacheRead);
		const reasoning = num(usage.reasoning);
		const total = num(usage.totalTokens) || input + output + cacheRead;
		if (total <= 0) continue;

		const model = typeof message.model === "string" && message.model ? message.model : "unknown";
		const entryId = typeof entry.id === "string" && entry.id ? entry.id : undefined;
		const dedupeKey = buildTurnDedupeKey(message, ts, model, input, output, cacheRead, total, entryId);

		records.push({
			dedupeKey,
			timestampMs: Number.isFinite(ts) ? ts : monthStartMs,
			model,
			input,
			output,
			cacheRead,
			reasoning,
			totalTokens: total,
		});
	}

	return records;
}

/** Convenience wrapper that parses and aggregates one JSONL session text into month/day/model totals. */
export function parseUltraSessionText(
	text: string,
	monthStartMs: number,
	dayStartMs: number,
): { month: PoolUsageTotals; today: PoolUsageTotals; byModel: Record<string, ModelPoolUsage> } {
	return aggregateTurnRecords(parseUltraSessionRecords(text, monthStartMs), monthStartMs, dayStartMs);
}

/** Deduplicates and aggregates turn records into month/day/model totals. */
export function aggregateTurnRecords(
	records: Iterable<UltraTurnRecord>,
	monthStartMs: number,
	dayStartMs: number,
): { month: PoolUsageTotals; today: PoolUsageTotals; byModel: Record<string, ModelPoolUsage> } {
	const month = emptyPoolTotals();
	const today = emptyPoolTotals();
	const byModel: Record<string, ModelPoolUsage> = {};
	const seen = new Set<string>();

	for (const rec of records) {
		if (rec.timestampMs < monthStartMs) continue;
		if (seen.has(rec.dedupeKey)) continue;
		seen.add(rec.dedupeKey);

		addRecordToTotals(month, rec);
		if (rec.timestampMs >= dayStartMs) addRecordToTotals(today, rec);

		const bucket = (byModel[rec.model] ??= { turns: 0, totalTokens: 0 });
		bucket.turns += 1;
		bucket.totalTokens += rec.totalTokens;
	}

	return { month, today, byModel };
}

async function listJsonlFiles(dir: string, out: string[] = []): Promise<string[]> {
	let entries;
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			await listJsonlFiles(full, out);
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			out.push(full);
		}
	}
	return out;
}

function fmtCountdown(remainingMs: number): string {
	return fmtDuration(Math.ceil(Math.max(0, remainingMs) / 1000) * 1000);
}

/**
 * Pure display resolver for the `geminiPool` statusline segment.
 *
 * - Never fabricates an official percentage.
 * - Keeps active 429 cooldown / monthly exhaustion / auth error visible even after
 *   switching to another provider (e.g. `magpie`), until resolved or expired.
 */
export function resolvePoolDisplay(
	snapshot: GeminiPoolSnapshot,
	options: {
		provider: string | undefined;
		visibility: GeminiPoolVisibility;
		nowMs?: number;
	},
): PoolDisplay | null {
	if (options.visibility === "off") return null;

	const nowMs = options.nowMs ?? Date.now();
	const isUltra = options.provider === GOOGLE_AI_ULTRA_PROVIDER;
	const isExhausted = snapshot.exhausted && (snapshot.exhaustedResetAt === null || snapshot.exhaustedResetAt > nowMs);
	const isBurst = snapshot.burstRetryUntil !== null && snapshot.burstRetryUntil > nowMs;
	const isAuthError = snapshot.authError;
	const isOAuthSoon =
		snapshot.oauthRemainingMs !== null && snapshot.oauthRemainingMs > 0 && snapshot.oauthRemainingMs < OAUTH_WARN_BEFORE_MS;

	if (options.visibility === "auto" && !isUltra && !isExhausted && !isBurst && !isAuthError) {
		return null;
	}

	if (isExhausted) {
		const eta = snapshot.exhaustedResetAt !== null ? fmtCountdown(snapshot.exhaustedResetAt - nowMs) : "";
		return { text: eta ? `0% ${eta}` : "0%", role: "error", urgent: true };
	}

	if (isAuthError) {
		return { text: "relogin", role: "error", urgent: true };
	}

	if (isBurst && snapshot.burstRetryUntil !== null) {
		return { text: `429 ${fmtCountdown(snapshot.burstRetryUntil - nowMs)}`, role: "warning", urgent: true };
	}

	const usedText = fmtPoolTokens(snapshot.month.totalTokens);

	if (isOAuthSoon && snapshot.oauthRemainingMs !== null) {
		return { text: `${usedText} !${fmtCountdown(snapshot.oauthRemainingMs)}`, role: "warning", urgent: true };
	}

	if (snapshot.monthlyBudgetTokens !== null && snapshot.monthlyBudgetTokens > 0) {
		const pct = (snapshot.month.totalTokens / snapshot.monthlyBudgetTokens) * 100;
		const role: Role = pct > 90 ? "error" : pct > 70 ? "warning" : "accent";
		return { text: `~${fmtPercent(pct)}`, role, urgent: pct > 70 };
	}

	return { text: usedText, role: "accent", urgent: false };
}

/** Human-readable detail report for `/statusline pool`. */
export function formatGeminiPoolDetail(snapshot: GeminiPoolSnapshot, nowMs = Date.now()): string {
	const lines: string[] = [];
	const isExhausted = snapshot.exhausted && (snapshot.exhaustedResetAt === null || snapshot.exhaustedResetAt > nowMs);
	const isBurst = snapshot.burstRetryUntil !== null && snapshot.burstRetryUntil > nowMs;

	let status = "OK (local Pi ledger; Google official meter not yet exposed)";
	if (isExhausted) {
		const eta = snapshot.exhaustedResetAt !== null ? `resets in ${fmtDuration(snapshot.exhaustedResetAt - nowMs)}` : "reset time unknown";
		status = `EXHAUSTED (${eta})`;
	} else if (snapshot.authError) {
		status = "AUTH EXPIRED (run /login google-ai-ultra)";
	} else if (isBurst && snapshot.burstRetryUntil !== null) {
		status = `BURST 429 (retry in ${fmtDuration(snapshot.burstRetryUntil - nowMs)})`;
	}

	lines.push(`Gemini Ultra Pool: ${status}`);
	lines.push(
		`Month: ${fmtPoolTokens(snapshot.month.totalTokens)} tok (${snapshot.month.turns} turns) | in ${fmtPoolTokens(snapshot.month.input)} · cache ${fmtPoolTokens(snapshot.month.cacheRead)} · out ${fmtPoolTokens(snapshot.month.output)} (think ${fmtPoolTokens(snapshot.month.reasoning)})`,
	);
	lines.push(`Today: ${fmtPoolTokens(snapshot.today.totalTokens)} tok (${snapshot.today.turns} turns)`);

	if (snapshot.monthlyBudgetTokens !== null && snapshot.monthlyBudgetTokens > 0) {
		const pct = (snapshot.month.totalTokens / snapshot.monthlyBudgetTokens) * 100;
		lines.push(`Personal budget: ~${fmtPercent(pct)} of ${fmtPoolTokens(snapshot.monthlyBudgetTokens)}`);
	}

	const modelParts = Object.entries(snapshot.byModel)
		.sort((a, b) => b[1].totalTokens - a[1].totalTokens)
		.map(([id, m]) => `${id}=${fmtPoolTokens(m.totalTokens)}(${m.turns}t)`);
	if (modelParts.length > 0) {
		lines.push(`Models: ${modelParts.join(" · ")}`);
	}

	if (snapshot.oauthRemainingMs !== null) {
		const authEta = snapshot.oauthRemainingMs > 0 ? `~${fmtDuration(snapshot.oauthRemainingMs)} left (7d est.)` : "likely expired (>7d since first seen)";
		lines.push(`OAuth: ${authEta}`);
	}

	return lines.join("\n");
}

function parseErrorCategory(value: unknown): PoolErrorCategory | null {
	return value === "allowance-exhausted" || value === "auth-expired" || value === "burst-429" ? value : null;
}

export class GeminiPoolTracker implements PoolDataSource {
	readonly kind = "local-ledger" as const;

	private readonly sessionsDir: string;
	private readonly authPath: string;
	private readonly statePath: string;
	private readonly config: GeminiPoolConfig;
	private readonly now: () => number;

	private readonly fileCache = new Map<string, CachedFileRecords>();
	private inFlight: Promise<boolean> | null = null;
	private stateLoaded = false;
	/** Incremented whenever live events mutate alert state, preventing startup loadState() from clobbering newer live state. */
	private liveAlertVersion = 0;

	/** Serializes disk writes so concurrent saves cannot race or restore stale state. */
	private saveChain: Promise<void> = Promise.resolve();
	private saveSeq = 0;

	/** Deduplicated records from the latest completed disk scan. */
	private scannedRecords: UltraTurnRecord[] = [];
	/** Optimistic in-memory turns from `message_end` not yet observed on disk. */
	private readonly pendingRecords = new Map<string, UltraTurnRecord>();

	private burstRetryUntil: number | null = null;
	private persisted: PersistedState = {
		version: 1,
		exhausted: false,
		exhaustedResetAt: null,
		exhaustedDetectedAt: null,
		authError: false,
		lastErrorCategory: null,
		refreshHash: null,
		tokenFirstSeenAt: null,
	};
	private updatedAt: number | null = null;

	constructor(options: GeminiPoolTrackerOptions = {}) {
		const agentDir = options.agentDir ?? defaultAgentDir();
		this.sessionsDir = options.sessionsDir ?? path.join(agentDir, "sessions");
		this.authPath = options.authPath ?? path.join(agentDir, "auth.json");
		this.statePath = options.statePath ?? path.join(agentDir, "gemini-pool-state.json");
		this.config = { ...DEFAULT_GEMINI_POOL_CONFIG, ...options.config };
		this.now = options.now ?? (() => Date.now());
	}

	isStale(nowMs = this.now()): boolean {
		return this.updatedAt === null || nowMs - this.updatedAt >= this.config.refreshTtlMs;
	}

	/** Synchronous, zero-I/O snapshot safe for the 4Hz render hot path; respects midnight/month rollover immediately. */
	snapshot(nowMs = this.now()): GeminiPoolSnapshot {
		const { monthStartMs, dayStartMs } = calendarKeys(nowMs);
		const combined: UltraTurnRecord[] = [];
		for (const rec of this.scannedRecords) combined.push(rec);
		for (const rec of this.pendingRecords.values()) combined.push(rec);

		const { month, today, byModel } = aggregateTurnRecords(combined, monthStartMs, dayStartMs);

		const exhaustedActive =
			this.persisted.exhausted &&
			(this.persisted.exhaustedResetAt === null || this.persisted.exhaustedResetAt > nowMs);

		const burstActive = this.burstRetryUntil !== null && this.burstRetryUntil > nowMs ? this.burstRetryUntil : null;

		const oauthRemainingMs =
			this.persisted.refreshHash && this.persisted.tokenFirstSeenAt !== null
				? this.persisted.tokenFirstSeenAt + OAUTH_GRANT_TTL_MS - nowMs
				: null;

		return {
			source: this.kind,
			month,
			today,
			byModel,
			burstRetryUntil: burstActive,
			exhausted: exhaustedActive,
			exhaustedResetAt: exhaustedActive ? this.persisted.exhaustedResetAt : null,
			authError: this.persisted.authError,
			oauthRemainingMs,
			lastErrorCategory: this.persisted.lastErrorCategory,
			monthlyBudgetTokens: this.config.monthlyBudgetTokens,
			updatedAt: this.updatedAt,
		};
	}

	/** Records an HTTP provider response from `after_provider_response`. */
	recordResponse(provider: string | undefined, status: number, headers: Record<string, string>, nowMs = this.now()): boolean {
		if (provider !== GOOGLE_AI_ULTRA_PROVIDER) return false;

		if (status >= 200 && status < 300) {
			const changed =
				this.burstRetryUntil !== null ||
				this.persisted.exhausted ||
				this.persisted.authError ||
				this.persisted.lastErrorCategory !== null;
			this.liveAlertVersion++;
			if (!changed) return false;
			this.burstRetryUntil = null;
			this.persisted.exhausted = false;
			this.persisted.exhaustedResetAt = null;
			this.persisted.exhaustedDetectedAt = null;
			this.persisted.authError = false;
			this.persisted.lastErrorCategory = null;
			void this.enqueueSave();
			return true;
		}

		if (status === 401) {
			this.liveAlertVersion++;
			const changed = !this.persisted.authError || this.persisted.lastErrorCategory !== "auth-expired";
			this.persisted.authError = true;
			this.persisted.lastErrorCategory = "auth-expired";
			if (changed) void this.enqueueSave();
			return changed;
		}

		if (status === 429) {
			this.liveAlertVersion++;
			const retrySeconds = parseRetryAfterSeconds(headers, nowMs);
			if (retrySeconds !== null && retrySeconds >= MIN_RESET_SECONDS) {
				this.burstRetryUntil = null;
				this.persisted.exhausted = true;
				this.persisted.exhaustedResetAt = nowMs + retrySeconds * 1000;
				this.persisted.exhaustedDetectedAt = nowMs;
				this.persisted.lastErrorCategory = "allowance-exhausted";
				void this.enqueueSave();
				return true;
			}
			const waitSeconds = retrySeconds !== null && retrySeconds > 0 ? retrySeconds : DEFAULT_BURST_RETRY_SECONDS;
			this.burstRetryUntil = nowMs + waitSeconds * 1000;
			return true;
		}

		return false;
	}

	/** Records an assistant `message_end` event for optimistic token updates and classified error parsing. */
	recordAssistantMessage(message: unknown, nowMs = this.now()): boolean {
		if (!message || typeof message !== "object") return false;
		const m = message as Record<string, unknown>;
		if (m.role !== "assistant" || m.provider !== GOOGLE_AI_ULTRA_PROVIDER) return false;

		if (m.stopReason === "error" && typeof m.errorMessage === "string" && m.errorMessage) {
			const kind = classifyUltraErrorText(m.errorMessage);
			if (kind === "allowance") {
				this.liveAlertVersion++;
				const parsedMs = parseResetDurationMs(m.errorMessage);
				this.burstRetryUntil = null;
				this.persisted.exhausted = true;
				if (parsedMs !== null) {
					this.persisted.exhaustedResetAt = nowMs + parsedMs;
				} else if (this.persisted.exhaustedResetAt !== null && this.persisted.exhaustedResetAt <= nowMs) {
					// Clear stale expired reset timestamp from an earlier cycle so exhaustion stays active.
					this.persisted.exhaustedResetAt = null;
				}
				this.persisted.exhaustedDetectedAt = nowMs;
				this.persisted.lastErrorCategory = "allowance-exhausted";
				void this.enqueueSave();
				return true;
			}
			if (kind === "auth") {
				this.liveAlertVersion++;
				this.persisted.authError = true;
				this.persisted.lastErrorCategory = "auth-expired";
				void this.enqueueSave();
				return true;
			}
			if (kind === "burst") {
				if (this.burstRetryUntil === null || this.burstRetryUntil <= nowMs) {
					const parsedMs = parseResetDurationMs(m.errorMessage) ?? DEFAULT_BURST_RETRY_SECONDS * 1000;
					this.burstRetryUntil = nowMs + parsedMs;
					return true;
				}
			}
			return false;
		}

		const usage = m.usage as Record<string, unknown> | undefined;
		if (!usage) return false;
		const input = num(usage.input);
		const output = num(usage.output);
		const cacheRead = num(usage.cacheRead);
		const reasoning = num(usage.reasoning);
		const total = num(usage.totalTokens) || input + output + cacheRead;
		if (total <= 0) return false;

		// Successful turn proves the pool and auth are live.
		let stateCleared = false;
		if (this.burstRetryUntil !== null || this.persisted.exhausted || this.persisted.authError) {
			this.liveAlertVersion++;
			this.burstRetryUntil = null;
			this.persisted.exhausted = false;
			this.persisted.exhaustedResetAt = null;
			this.persisted.exhaustedDetectedAt = null;
			this.persisted.authError = false;
			this.persisted.lastErrorCategory = null;
			stateCleared = true;
		}

		const model = typeof m.model === "string" && m.model ? m.model : "unknown";
		const ts = typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : nowMs;
		const dedupeKey = buildTurnDedupeKey(m, ts, model, input, output, cacheRead, total);
		this.pendingRecords.set(dedupeKey, {
			dedupeKey,
			timestampMs: ts,
			model,
			input,
			output,
			cacheRead,
			reasoning,
			totalTokens: total,
		});

		if (stateCleared) void this.enqueueSave();
		return true;
	}

	/** Async background refresh of persisted state, passive auth fingerprint, and incremental session ledger. */
	refresh(nowMs = this.now()): Promise<boolean> {
		if (this.inFlight) return this.inFlight;
		const run = this.doRefresh(nowMs).finally(() => {
			if (this.inFlight === run) this.inFlight = null;
		});
		this.inFlight = run;
		return run;
	}

	/** Wait for any queued state writes to finish (useful in tests and shutdown). */
	flushSaves(): Promise<void> {
		return this.saveChain;
	}

	private async doRefresh(nowMs: number): Promise<boolean> {
		const before = JSON.stringify(this.snapshot(nowMs));

		if (!this.stateLoaded) {
			await this.loadState();
			this.stateLoaded = true;
		}

		// Auto-clear expired exhaustion state when reset time has passed.
		if (this.persisted.exhausted && this.persisted.exhaustedResetAt !== null && nowMs >= this.persisted.exhaustedResetAt) {
			this.persisted.exhausted = false;
			this.persisted.exhaustedResetAt = null;
			this.persisted.exhaustedDetectedAt = null;
			this.persisted.lastErrorCategory = null;
			await this.enqueueSave();
		}

		await this.observeAuthFingerprint(nowMs);
		await this.scanSessions(nowMs);
		this.updatedAt = nowMs;

		const after = JSON.stringify(this.snapshot(nowMs));
		return before !== after;
	}

	private async scanSessions(nowMs: number): Promise<void> {
		const { monthKey, monthStartMs } = calendarKeys(nowMs);
		const files = await listJsonlFiles(this.sessionsDir);
		const present = new Set(files);

		for (const cachedPath of this.fileCache.keys()) {
			if (!present.has(cachedPath)) this.fileCache.delete(cachedPath);
		}

		const deduped = new Map<string, UltraTurnRecord>();

		for (const file of files) {
			let stat;
			try {
				stat = await fs.stat(file);
			} catch {
				this.fileCache.delete(file);
				continue;
			}
			const cached = this.fileCache.get(file);
			let parsed: CachedFileRecords;
			if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.monthKey === monthKey) {
				parsed = cached;
			} else {
				let text = "";
				try {
					text = await fs.readFile(file, "utf8");
				} catch {
					continue;
				}
				parsed = {
					mtimeMs: stat.mtimeMs,
					size: stat.size,
					monthKey,
					records: parseUltraSessionRecords(text, monthStartMs),
				};
				this.fileCache.set(file, parsed);
			}

			for (const rec of parsed.records) {
				if (!deduped.has(rec.dedupeKey)) deduped.set(rec.dedupeKey, rec);
			}
		}

		this.scannedRecords = [...deduped.values()];

		// Only evict pending records that have now appeared on disk (or rolled out of the current month).
		// Unflushed / in-flight / `--no-session` turns remain intact without double-counting.
		for (const [key, rec] of this.pendingRecords) {
			if (deduped.has(key) || rec.timestampMs < monthStartMs) {
				this.pendingRecords.delete(key);
			}
		}
	}

	/** Read-only check of auth.json refresh-token hash to detect new /login without touching credentials. */
	private async observeAuthFingerprint(nowMs: number): Promise<void> {
		let raw: string;
		try {
			raw = await fs.readFile(this.authPath, "utf8");
		} catch {
			return;
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}
		const entry = parsed[GOOGLE_AI_ULTRA_PROVIDER] as Record<string, unknown> | undefined;
		const refresh = typeof entry?.refresh === "string" && entry.refresh ? entry.refresh : null;
		if (!refresh) {
			if (this.persisted.refreshHash !== null) {
				this.persisted.refreshHash = null;
				this.persisted.tokenFirstSeenAt = null;
				await this.enqueueSave();
			}
			return;
		}
		const digest = hashToken(refresh);
		if (digest !== this.persisted.refreshHash) {
			const wasKnown = this.persisted.refreshHash !== null;
			this.persisted.refreshHash = digest;
			this.persisted.tokenFirstSeenAt = nowMs;
			// Only clear authError when rotating from a previously known token to a newly logged-in one.
			if (wasKnown) {
				this.persisted.authError = false;
				if (this.persisted.lastErrorCategory === "auth-expired") {
					this.persisted.lastErrorCategory = null;
				}
			}
			await this.enqueueSave();
		}
	}

	private async loadState(): Promise<void> {
		try {
			const raw = await fs.readFile(this.statePath, "utf8");
			const data = JSON.parse(raw) as Partial<PersistedState>;
			if (data && data.version === 1) {
				// Only hydrate persisted alert state if no live 200/401/429 event has occurred since startup.
				if (this.liveAlertVersion === 0) {
					this.persisted.exhausted = Boolean(data.exhausted);
					this.persisted.exhaustedResetAt = typeof data.exhaustedResetAt === "number" ? data.exhaustedResetAt : null;
					this.persisted.exhaustedDetectedAt = typeof data.exhaustedDetectedAt === "number" ? data.exhaustedDetectedAt : null;
					this.persisted.authError = Boolean(data.authError);
					this.persisted.lastErrorCategory = parseErrorCategory(data.lastErrorCategory);
				}
				// Always restore token fingerprint metadata if we haven't observed a token yet.
				if (this.persisted.refreshHash === null && typeof data.refreshHash === "string") {
					this.persisted.refreshHash = data.refreshHash;
					this.persisted.tokenFirstSeenAt = typeof data.tokenFirstSeenAt === "number" ? data.tokenFirstSeenAt : null;
				}
			}
		} catch {
			// Fresh install or unreadable state file: start clean.
		}
	}

	private enqueueSave(): Promise<void> {
		// Snapshot the current state synchronously when queued so writes strictly follow state transition order.
		const payload = JSON.stringify(this.persisted, null, 2);
		const run = this.saveChain.then(() => this.writeStateAtomic(payload));
		this.saveChain = run.catch(() => {});
		return run;
	}

	private async writeStateAtomic(payload: string): Promise<void> {
		const seq = ++this.saveSeq;
		const tmp = `${this.statePath}.${process.pid}.${seq}.tmp`;
		try {
			await fs.mkdir(path.dirname(this.statePath), { recursive: true });
			await fs.writeFile(tmp, payload, { mode: 0o600 });
			await fs.rename(tmp, this.statePath);
		} catch {
			try {
				await fs.unlink(tmp);
			} catch {
				// Best-effort cleanup.
			}
		}
	}
}
