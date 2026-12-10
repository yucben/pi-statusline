# What we took from `agy-statusline`, and what we left

Compared at `Hariketsu/agy-statusline@bf769de3` and `pi-statusline@bb61c462`. The two tools
read different hosts: `agy` sends one status JSON document to a Bash script; Pi renders a
synchronous footer from live session state. Similar-looking fields do not always measure the
same thing, so each capability was checked against its source before adoption.

| Capability | `agy-statusline` | This extension | Decision |
|---|---|---|---|
| Width handling | Fixed tiers at 75/100 columns hide secondary detail | Measures painted columns, then adapts to the actual line | Adopted the idea, not the thresholds |
| Context reading | Uses reported usage, effective compact limit and remaining-token thresholds | Uses Pi's reported window and percentage | Kept Pi's numbers; fixed cache freshness |
| Quota | `gemini-5h` / `gemini-weekly` snapshots from `agy` | Local monthly ledger for Pi's shared Ultra models plus live 429/401 state | Kept separate; different sources |
| Palette | Fixed Gruvbox categories | Theme-aware light/dark palettes and chip or text painting | Kept Pi's theme handling |
| Git detail | Branch, ahead/behind, staged and unstaged line counts | Same facts from cached `git` reads | No change needed |
| Icons | Nerd Font with no alternate sets | Nerd Font, emoji or none | Kept the portable sets |

## Width: the tier thresholds did not survive the move

`agy` treats a payload's `terminal_width` as the layout tier. Pi already hands `render` the
exact column count, and a fixed tier hides the same facts on a 1,800-column monitor as on a
75-column split, while long model or branch names can overflow inside a "wide" tier.

The AGY policy was replayed through the real Pi painting and measurement path. Across 96
font/style/theme/width cases, assuming fixed tiers and joining the result without clipping
overflowed in 82 cases. The baseline Pi layout never overflowed, but lost the pool alert in
28 cases and the context reading in 16.

The adopted layout measures first, then:

1. compacts detail (ahead/behind counts, context bar),
2. hides secondary facts by priority,
3. shortens branch and model labels,
4. reserves the last columns for the pool reading.

In a host-width replay of 360 cases (ANSI, CJK, emoji, four widths, three icon sets, three
styles, light/dark, four pool states), it overflowed in none, kept the pool and context in all,
and rendered in a 0.038 ms median. The full-width layout is unchanged.

## Context: colors describe the window, not compaction time

`agy` can combine a compact limit and a remaining-token threshold. At first glance that warns
earlier than a percentage. Running Pi's own `shouldCompact()` against its settings shows why
the rule cannot be transplanted directly:

| Window | Used | Reserve | Pi compacts | 70% color rule | AGY 8%/15% rule |
|---|---|---|---|---|---|
| 32k | 16k | 16k default | yes | calm | warning |
| 200k | 150k | 16k | no | warning | calm |
| 1M | 610k | 400k override | yes | calm | calm |

The same 32k window is at its compaction threshold while well under 70%. `reserveTokens` can
be raised to 400k for one model, moving the trigger far below 90%. Virtual models can also
route to a physical model with a different limit, and no public API exposes which one is
active. Calculating a limit from the nominal window would produce a confident wrong warning.

So the segment keeps Pi's window percentage and its 70/90% colors. The real defect was
freshness: a cached reading could outlive a model switch, a completed turn on a routed model,
a compaction or a tree navigation. The cache key now includes provider, model and window, and
those lifecycle events invalidate it.

## Quota: two ledgers, two meanings

`agy` reports `remaining_fraction` per 5-hour and weekly bucket. Pi's `google-ai-ultra`
provider does not expose that shape: normal responses carry no remaining balance, and only
429/401 responses indicate limits or authentication failures. Adding `gemini-5h` to Pi would
invent a bucket that the host never reports.

The Pi extension therefore keeps its own monthly ledger over local Ultra session usage, plus
live alerts. `✦ 3.29M` is locally recorded usage, `~` marks a personal reference budget, and
`/statusline pool` gives the breakdown. Other authorized apps are outside that ledger. The
weekly/5-hour model remains an `agy` concern; a future official usage meter can plug into the
`PoolDataSource` interface without changing the display.

## Smaller things

- The `agy` palette is deliberately fixed. Pi themes can be light or dark and report their
  color mode, so this extension keeps resolved theme colors and repaints every run.
- `agy` omits untracked files from its diff counts. Pi's implementation already matches that.
- `agy` has no alternate icon set; Pi's `emoji` and `none` options matter on terminals
  without a Nerd Font.
- The Bash script trims model effort from a display string. Pi exposes the thinking level
  separately, so the footer renders it as its own fact.

## Evidence

- `scripts/check-layout.mjs`: host-width replay with the real `pi-tui` measurement and
  truncation. Set `BASELINE_DIR` to compare against a previous checkout.
- `tests/render.test.ts`: layout policy with ASCII fixtures.
- `tests/context.test.ts` and `tests/extension.test.ts`: cache keying, lifecycle refreshes and
  settings timing.
- Real Pi 1.9.0 PTY at 120/80/60/100/120 columns: chips retained, no line exceeded the terminal
  width, context and pool readings present. The PTY run also exposed the settings read that
  happened before Pi had bound its runtime; that now happens in `session_start`.
