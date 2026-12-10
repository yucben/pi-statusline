# How it works

The footer renders synchronously on the interactive path, so everything here is shaped by
one constraint: a render must never wait on a process or a network call. Every slow or
expensive read is cached and refreshed in the background, then one more render is
requested.

## Hooking into pi

At `session_start`, the extension reads effective settings and initializes its data sources,
then replaces pi's footer. Pi 1.9.0 binds `getSettings()` after extension factories run, so
reading settings in the factory would fall back to defaults.

```ts
ctx.ui.setFooter((tui, theme, footerData) => ({
  render(width) { return [line]; },
  invalidate() {},
  dispose() { /* clear the ticker, unsubscribe */ },
}));
```

| Source | Provides |
|---|---|
| `ctx.model`, `ctx.thinkingLevel` | model id and thinking level |
| `ctx.cwd` | working directory |
| `ctx.getContextUsage()` | context tokens, window, percent |
| `ctx.sessionManager` | session id, entries, branch, leaf id |
| `footerData.getGitBranch()` | branch, maintained by pi's own watcher |
| `footerData.getExtensionStatuses()` | what other extensions published via `setStatus()` |
| `ctx.ui.theme` | theme tokens, `appearance` (`dark`/`light`), color mode |

`footerData` is the reason this has to be a footer rather than a widget: the branch and the
other extensions' statuses are not accessible anywhere else.

## Rendering

```
segments.ts ──▶ Segment[] (parts, compactParts, priority, minWidth) ──▶ render.ts ──▶ one line
                 parts: { text, role, bold? }
```

- `segments.ts` is pure: given a snapshot of state it returns what to show. No pi imports,
  so it is directly testable.
- `render.ts` groups adjacent parts by color role and measures the painted runs. On overflow,
  it uses compact forms, removes secondary facts by priority, then shortens flexible labels.
  At extreme widths it keeps the highest-priority reading; space freed by removal is returned
  to shortened labels. Sorting uses a separate list, preserving configured order and caller data.
  Width and painting are injected (`visibleWidth`, `truncateToWidth` from pi-tui, plus the
  paint function), which keeps the module free of pi dependencies.
- `palette.ts` maps roles to colors and decides between theme tokens and the fixed
  palettes.
- Width helpers are imported lazily and can be injected (`StatuslineOptions.width`), so the
  entry point is testable in Node without pi-tui.

## How each number is produced

**Context** comes from `ctx.getContextUsage()`: `{ tokens, contextWindow, percent }`. The
gauge glyph changes at 20%, 50% and 85%; the color at 70% and 90%. After a compaction the
value is `null` until the next response, so the segment disappears rather than showing a
stale number. Percentages retain Pi's reported model-window denominator. These colors
measure window usage; predicting automatic compaction would additionally require Pi's
resolved reserve settings and routed-model limits. Model selection, assistant completion,
compaction and tree navigation invalidate the cache immediately.

**Gemini Ultra pool** uses an asynchronous local session ledger and live response status.
See [the data scope](configuration.md#google-ai-ultra-data). The renderer consumes a snapshot
through the pool data-source abstraction, leaving collection outside the render path.

**Cache hit rate** is `cacheRead / (input + cacheRead + cacheWrite)` of the latest assistant
message — the same definition pi's built-in footer uses, so the numbers agree. It is a
per-turn figure: it describes the prompt that was just sent, not the session.

**Throughput** is measured over content-bearing stream deltas (`text_delta`,
`thinking_delta`, `toolcall_delta`): `message_start` opens a turn, the first and last
content deltas bound the decode window, and `message_end` supplies the provider's own
`usage.output` (with `usage.reasoning` and `durationMs`). Lifecycle markers (`*_start`,
`*_end`) are ignored, and stream teardown after the last delta is excluded.

Live mid-stream readings wait until at least 500ms and 3 content deltas have arrived so
initial burst packets never flash inflated rates. On completion, three cases fall back to
a turn-level window marked with a leading `~`: no deltas arrived, the content-delta burst
lasted under 300ms (too short to isolate decode time), or significant server-side reasoning
(`≥ 20%` of `usage.output`) occurred silently before streaming began. Stream-driven redraws
are throttled to four per second; the finish always triggers one.

**Line counts** come from `git diff HEAD --shortstat`: staged and unstaged changes against
`HEAD`, each line counted once, untracked files excluded. **Ahead/behind** come from the
`# branch.ab +N -M` header of `git status --porcelain=v2 --branch`, which is issued in
parallel with the shortstat read. Both use `--no-optional-locks` so they never take the index
lock, and a failing `HEAD` (a repository with no commits) resolves to zero instead of breaking
the segment. The branch itself comes from pi's watcher, so the first frame already shows it
before the background read answers.

**Elapsed time** is the first session entry's timestamp to now, so it survives a resume
instead of restarting at each launch.

## Caching

| Cache | Key | Why |
|---|---|---|
| `ContextCache` | session leaf id + provider/model/window + 1s TTL; lifecycle invalidation | `getContextUsage()` walks the branch; the footer renders on every frame |
| `SessionUsageCache` | session leaf id | reading the branch copies every entry; needed for the cache rate |
| `DiffStats` | cwd + `gitTtlMs` | one `git` process per TTL at most, single-flight, result notifies the renderer only when it changed |

The elapsed-time ticker (`tickMs`) is the only recurring timer. It also refreshes git data
when the snapshot has gone stale, so an idle session settles into one cheap render per
second.

## Failure behaviour

Everything optional degrades to "not shown": no git, no cache numbers, no throughput, no
statuses. A malformed settings file or an unknown key falls back to the default. Nothing in
this extension throws during `render`.
