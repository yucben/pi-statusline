# Configuration

Everything is optional. Settings live under the `statusline` key in
`~/.pi/agent/settings.json`, next to the rest of your pi configuration. Run `/reload`
after changing them. The extension reads the effective settings at `session_start`, after
Pi has initialized its runtime; it does not reread settings on every frame.

```json
{
  "statusline": {
    "enabled": true,
    "segments": ["model", "thinking", "dir", "git", "diff", "context", "geminiPool", "cache", "tps", "duration", "statuses"],
    "separator": " · ",
    "modelNames": {},
    "showStatuses": true,
    "icons": "nerd",
    "style": "text",
    "contextBar": false,
    "tickMs": 1000,
    "gitTtlMs": 5000,
    "geminiPool": {
      "visibility": "auto",
      "monthlyBudgetTokens": null,
      "refreshTtlMs": 15000
    }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Start with the custom footer installed |
| `segments` | all, in the order above | Which segments to show, and in what order |
| `separator` | `" "` for `chips`, `" · "` otherwise | Text between segments |
| `modelNames` | `{}` | Display names for models, keyed by full id or its last path segment |
| `showStatuses` | `true` | Append the statuses other extensions publish |
| `icons` | `"nerd"` | `"nerd"`, `"emoji"` or `"none"` |
| `style` | `"text"` | `"text"`, `"chips"` or `"theme"`; see [Colors](#colors) |
| `contextBar` | `false` | Draw context usage as a ten-cell bar before the numbers |
| `tickMs` | `1000` | How often the elapsed-time segment redraws |
| `gitTtlMs` | `5000` | How long a git snapshot stays fresh before a background refresh |
| `geminiPool.visibility` | `"auto"` | `"auto"` (show on `google-ai-ultra` or active 429/401), `"always"`, or `"off"` |
| `geminiPool.monthlyBudgetTokens` | `null` | Optional personal monthly reference cap (prefixed with `~`, never an official Google quota) |
| `geminiPool.refreshTtlMs` | `15000` | How long a background session-ledger scan stays fresh |

Unknown keys and wrong types are ignored, never fatal.

## Segments

| Id | Shows | Example | Notes |
|---|---|---|---|
| `model` | Active model | `chat-model` | Last path segment of `ctx.model.id`, snapshot dates dropped |
| `thinking` | Thinking level | `󰧑 max` | Hidden when the level is `off` |
| `dir` | Directory | `pi-statusline` | Basename of the working directory |
| `git` | Branch, ahead/behind | ` main ↑2 ↓1` | Branch from pi's footer data, counts from `git status`; hidden outside a repository |
| `diff` | Line counts | `+12 −3` | `git diff HEAD --shortstat`; hidden on a clean tree |
| `context` | Context usage | `󰡳 15%/1M` | Gauge glyph steps at 20/50/85%, color at 70/90% |
| `geminiPool` | Google AI Ultra shared monthly pool | `✦ 1.05M` | Local Pi ledger across the 4 shared Ultra models + live 429/401 status |
| `cache` | Prompt cache hit rate | ` 38%` | Only appears below 50% |
| `tps` | Throughput of the last turn | `󰓅 42.4t/s` | Hidden until a turn has been measured; `~` marks an estimate |
| `duration` | Time since the session started | `󰅐 1h2m` | Redraws every `tickMs` |
| `statuses` | Other extensions' statuses | `2 jobs` | From `ctx.ui.setStatus()` |

The layout measures actual terminal columns, including ANSI styling, wide characters and
emoji. A line that fits keeps all configured segments and their order. When space runs out:

1. Hide ahead/behind detail and the optional context bar while keeping the branch and numbers.
2. Hide statuses, duration, throughput, diff, thinking level and directory, in that order.
3. Shorten branch and model labels with an ellipsis, keeping context and pool readings intact.
4. At extreme widths, remove branch, cache warning, model and context before the pool reading.

Widening the terminal restores the hidden details. Context percentages use Pi's reported
model window; the 70/90% colors indicate window usage. Pi's automatic compaction threshold
also depends on its `compaction.reserveTokens` settings.

### Google AI Ultra data

The pool segment combines this machine's Pi session ledger with observed 429/401 status.
`✦ 3.29M` means locally recorded monthly token usage. A configured personal reference budget
uses `~`; Google has not exposed an official remaining-balance meter for this integration.
Activity from other authorized apps is outside the local ledger. agy-statusline's 5-hour
and weekly snapshots describe a different quota source and are not imported into this pool.
Use `/statusline pool` for the breakdown and [the design comparison](agy-comparison.md) for
the integration decisions.

## Examples

Minimal, no git, no numbers:

```json
{ "statusline": { "segments": ["model", "dir", "context"] } }
```

Plain text for a terminal without a Nerd Font:

```json
{ "statusline": { "icons": "none" } }
```

Background blocks instead of colored text:

```json
{ "statusline": { "style": "chips" } }
```

A context bar instead of bare numbers:

```json
{ "statusline": { "contextBar": true } }
```

Rename a model without touching the rest:

```json
{ "statusline": { "modelNames": { "vendor/chat-model": "CM" } } }
```

## Colors

`style` decides how color is applied:

| Value | Look |
|---|---|
| `text` (default) | Gruvbox Light or Dark palette as foreground colors, no backgrounds |
| `chips` | The same palette painted as background blocks |
| `theme` | pi's own semantic tokens: adapts to any theme, lower chroma |

The palette is chosen from the appearance the terminal reports, and only used when the
terminal reports truecolor support — otherwise the extension falls back to pi's theme
tokens rather than emitting escapes the terminal cannot show. Themes define interface
tokens only, so identity roles map to the nearest one: directory → `success`,
branch → `accent`, throughput → `warning`.

The light and dark identity colors are the same values (`#458588` model, `#689D6A`
directory, `#B16286` branch), because they were sampled from the original Claude Code bar
on a light terminal, where the same hues are used. Quiet facts share one faint grey.

## Commands

| Command | Effect |
|---|---|
| `/statusline` | Toggle between the custom footer and pi's built-in one |
| `/statusline pool` | Show Google AI Ultra shared-pool monthly/daily breakdown, per-model totals, 429 status, and OAuth estimate |
| `/statusline debug` | Print the raw numbers behind the footer: style, tps counters, cache rate, context, geminiPool, git state, status count |
