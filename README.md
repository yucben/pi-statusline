# pi-statusline

[![npm version](https://img.shields.io/npm/v/@hariketsu/pi-statusline?style=flat-square&color=458588)](https://www.npmjs.com/package/@hariketsu/pi-statusline)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-689D6A?style=flat-square)](https://nodejs.org)
[![test](https://github.com/Hariketsu/pi-statusline/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/Hariketsu/pi-statusline/actions/workflows/test.yml)
[![license](https://img.shields.io/npm/l/@hariketsu/pi-statusline?style=flat-square&color=B16286)](./LICENSE)
[![pi package](https://img.shields.io/badge/pi-package-458588?style=flat-square)](https://pi.dev/packages/@hariketsu/pi-statusline)

One line under the editor with the few facts you actually look at while working:
which model is answering, where you are, what changed, how much context is left, and
how fast the tokens are coming.

![pi-statusline on a light and a dark terminal](assets/preview.png)

## Install

```sh
pi install git:github.com/yucben/pi-statusline
```

Start a new session or run `/reload`. This fork adds Gemini Ultra tracking and adaptive
narrow layouts to [Hariketsu/pi-statusline](https://github.com/Hariketsu/pi-statusline).
See [the comparison with agy-statusline](docs/agy-comparison.md) for the integration choices.

`/statusline` switches back to pi's built-in footer; `/statusline debug` prints the raw
numbers behind each segment when something looks off.

## What it shows

| | |
|---|---|
| **Model and thinking level** | `chat-model · 󰧑 max` |
| **Where you are** | directory, branch, `↑2 ↓1` against upstream, `+12 −3` working-tree lines |
| **How much room is left** | `󰡳 15%/1M`; the gauge steps at 20/50/85%, the color at 70/90% |
| **Gemini Ultra usage** | `✦ 3.29M` local monthly usage, with live rate-limit and login alerts; `/statusline pool` opens details |
| **How fast it is going** | `󰓅 42.4t/s` for the last turn, measured from the stream |
| **How long you have been here** | `󰅐 1h2m` |
| **What other extensions need** | their `ctx.ui.setStatus()` text, appended as-is |

Anything without data stays hidden — no `--` placeholders. The prompt cache only speaks up
when it stops working (below 50% hit rate).

Narrow terminals keep context and pool readings by hiding secondary details and shortening
branch/model labels. Widening the terminal restores the full line.

Colors come from the terminal: the light and dark Gruvbox palettes are picked from what the
terminal reports, so the line reads well either way.

## Requirements

- [pi](https://pi.dev) 1.5 or newer, in interactive mode (the footer is a TUI component)
- Node.js 22.19+
- A Nerd Font for the icons; set `"icons": "emoji"` or `"none"` to use something else

## Make it yours

Settings live in `~/.pi/agent/settings.json` next to the rest of your pi configuration:

```json
{
  "statusline": {
    "segments": ["model", "dir", "git", "diff", "context", "tps", "duration"],
    "separator": " · ",
    "icons": "nerd"
  }
}
```

Every segment is optional and reorderable; `style` switches between colored text and
background blocks. The full list of keys is in
[docs/configuration.md](./docs/configuration.md).

## Privacy

It reads Pi's session state and asks `git` for line counts. Gemini Ultra tracking stores
sanitized alert state and a token fingerprint in `~/.pi/agent/gemini-pool-state.json` with
mode `0600`; credentials are read only. The extension makes no network calls and sends no
telemetry. See [pool data scope](docs/configuration.md#google-ai-ultra-data) for what the
local ledger measures.

## Documentation

- [Configuration](./docs/configuration.md) — every setting, every segment
- [How it works](./docs/internals.md) — what it reads from pi, how each number is measured
- [Development](./docs/development.md) — tests, adding a segment, the preview script
- [Publishing](./docs/publishing.md) — npm scope, gallery, release checklist

## License

MIT
