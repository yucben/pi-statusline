/**
 * Joins segments into one line that fits the terminal width.
 *
 * Parts that share a role are painted as one run, so a chip can contain an icon
 * and its value while `+12` and `−3` still become separate blocks. Width handling
 * and painting are injected, which keeps this module testable without pi.
 */

import type { Part, Segment } from "./types.ts";

export interface RenderOptions {
	width: number;
	separator: string;
	/** Paints one run of parts that share a role; `chip` is false for quiet segments. */
	paint(parts: Part[], chip: boolean): string;
	visibleWidth(text: string): number;
	truncate(text: string, width: number): string;
}

/** Consecutive parts with the same role form one run. */
export function groupRuns(parts: Part[]): Part[][] {
	const runs: Part[][] = [];
	for (const part of parts) {
		if (!part.text) continue;
		const current = runs.at(-1);
		if (current?.[0]?.role === part.role) current.push(part);
		else runs.push([part]);
	}
	return runs;
}

interface Candidate {
	segment: Segment;
	text: string;
	/** Unshortened text, captured before labels are cut. */
	full: string;
}

/** Compact details, hide secondary facts, then shorten labels to preserve readings. */
export function renderSegments(segments: Segment[], options: RenderOptions): string {
	const { width, separator, paint, visibleWidth, truncate } = options;
	if (width <= 0) return "";
	const kept: Candidate[] = segments.map((segment) => ({ segment, text: draw(segment), full: "" }));
	const pad = paint([{ text: separator, role: "dim" }], false);
	const padWidth = visibleWidth(pad);
	const priority = (segment: Segment): number => segment.priority ?? (segment.optional ? 0 : 100);
	// Sorting an independent list preserves both caller data and configured display order.
	const low = [...kept].reverse().sort((a, b) => priority(a.segment) - priority(b.segment));
	const high = [...low].reverse();

	function draw(segment: Segment, parts = segment.parts): string {
		return groupRuns(parts).map((run) => paint(run, segment.chip !== false)).join(" ");
	}
	function size(): number {
		return kept.reduce((sum, item) => sum + visibleWidth(item.text), 0) + Math.max(0, kept.length - 1) * padWidth;
	}
	function output(): string {
		return kept.map((item) => item.text).join(pad);
	}
	function remove(item: Candidate): void {
		const index = kept.indexOf(item);
		if (index >= 0) kept.splice(index, 1);
	}

	/** Exactly wide enough: shorten labels by the overflow, keeping their minimum. */
	function squeeze(): void {
		for (const item of low) {
			const minimum = item.segment.minWidth;
			if (minimum === undefined) continue;
			const current = visibleWidth(item.text);
			const target = Math.max(minimum, current - (size() - width));
			if (target < current) item.text = truncate(item.text, target);
			if (size() <= width) return;
		}
	}

	/** Hand space freed by a removal back to shortened labels. */
	function expand(): void {
		for (const item of high) {
			if (!kept.includes(item) || item.segment.minWidth === undefined) continue;
			const spare = width - size();
			if (spare <= 0) return;
			const target = visibleWidth(item.text) + spare;
			item.text = target >= visibleWidth(item.full) ? item.full : truncate(item.full, target);
		}
	}

	if (size() <= width) return output();
	for (const item of low) {
		if (!item.segment.compactParts) continue;
		const compact = draw(item.segment, item.segment.compactParts);
		if (visibleWidth(compact) < visibleWidth(item.text)) item.text = compact;
		if (size() <= width) return output();
	}
	for (const item of low) {
		if (kept.length <= 1) break;
		if (!item.segment.optional || item.segment.minWidth !== undefined) continue;
		remove(item);
		if (size() <= width) return output();
	}
	for (const item of kept) item.full = item.text;
	squeeze();
	if (size() <= width) return output();
	// Extremely narrow terminals: keep the highest-priority fact, even when it is last.
	for (const item of low) {
		if (kept.length <= 1) break;
		remove(item);
		if (size() <= width) {
			expand();
			return output();
		}
	}
	return truncate(output(), width);
}
