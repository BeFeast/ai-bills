# Zecori for the Omarchy bar

One bar icon and one panel for the limits your Zecori instance already knows:
every account's remaining allowance and reset time, and today's usage per
client label (the machines and tools behind your proxy keys). The bar shows the
Zecori mark with narrow monochrome quota meters, one per selected provider.
Full means quota remains, an empty outline means zero, and a dash means unknown.
Names and exact percentages live in the tooltip and account panel. An exclamation
mark signals stale data or a fetch error. Choose providers and their left-to-right
order in the service's **Desktop bar** section; all clients follow the next refresh.
Each known account has equal weight within its provider, not a capacity-weighted pool.
Older servers use an automatic alphabetical selection of up to eight providers.

The widget is a display only. It polls `GET /api/widget` of your instance with
a **device token** — a read-only credential that can do nothing else: it cannot
ingest snapshots, change subscriptions or open account browsers. The same
functions that draw "Limits now" on the Overview produce the numbers here, so
the two always agree.

## Install

Requirements: Omarchy 4 (`omarchy-shell`), `curl`, `jq`.

1. Issue a device token as a signed-in admin of your tenant:

   ```sh
   curl -X POST "$ZECORI/api/device-tokens" -H 'content-type: application/json' \
     -H "cookie: <your session>" -d '{"label":"laptop"}'
   ```

   The answer carries the token once; the instance keeps only its digest.
   Revoke with `DELETE /api/device-tokens/<id>`, list with `GET /api/device-tokens`.

2. Put the token on the machine, readable by you alone:

   ```sh
   install -d -m 0700 ~/.config/zecori
   printf '%s\n' 'zd_…' > ~/.config/zecori/token && chmod 0600 ~/.config/zecori/token
   ```

3. Install the plugin from this directory and place it in the bar:

   ```sh
   ./install.sh --section right --after omarchy.agents
   ```

   `install.sh` copies the files to `~/.config/omarchy/plugins/befeast.zecori/`,
   rescans plugins and enables the widget. Any `omarchy plugin enable` placement
   flag (`--section`, `--before`, `--after`, `--index`) is passed through.

If all your agents go through the pool and the stock `omarchy.agents` tabs only
report "Waiting for auth", hide them; the agents widget leaves the bar on its own
when no provider is enabled:

```sh
omarchy bar set omarchy.agents providers '{"claude":{"enabled":false},"codex":{"enabled":false}}' --json
```

## Settings

Set with `omarchy bar set befeast.zecori <key> <value> [--json]`:

| Key | Default | What it does |
|---|---|---|
| `baseUrl` | `https://zecori.befeast.com` | The instance that holds your tenant |
| `tokenPath` | `~/.config/zecori/token` | File with the device token; owner-only (`0600`), no group or other bits |
| `refreshIntervalSec` | `300` | How often the widget polls (`--json` for numbers) |
| `glyph` | `coin` | Bar mark: `coin` (the Zecori Z in a coin with ear discs) or `face` (the schematic Zecori head) |

## Panel

- **Hero** — the mark, snapshot time of the collector, when the widget last read.
  A banner appears when the instance is unreachable, the token is refused, or
  the snapshot is older than fifteen minutes.
- **Limits now** — one block per account: the tightest account-wide window with a
  meter that drains as the allowance is used and its reset countdown, then the
  other windows in one line — a model-scoped allowance (Claude's per-model weekly)
  is listed there with its reset when it is low, so "0 %" for one model never reads
  as the whole account being out. Below 25 % left the value is bold, below 10 % (or exhausted) it turns
  urgent, and so does the bar icon.
- **Models** — one row per model-scoped allowance across the pool (Claude's
  per-model weekly). The pool fails over between accounts, so the row answers
  "can this model be used": the account with the most left sets the value and
  the meter, and one chip per account shows its own remaining — urgent when it
  has nothing left, bold below 25 %, hollow with `—` when the account reports no
  such window right now. With every account out the row turns urgent and says
  when the nearest reset is. The bar tooltip ends with the same answer
  (`· Fable 25% (<account>)` or `· Fable none`); the bar label does not change.
- **Today by client** — one row per client label of today's ledger with the
  api-equivalent cost, tokens and requests; the bar behind each row is scaled to
  the heaviest client.
- **Footer** — the key hints on the left and an "Open Zecori" link on the
  right that opens the configured `baseUrl` in the default browser and closes
  the panel, matching the macOS widget.

## Interactions

- Bar: left = panel, middle = refresh now.
- Panel: `r` or Enter refresh, `j`/`k` scroll, Tab moves to the neighbouring
  bar panel, Esc closes, "Open Zecori" opens the web app.
- IPC: `omarchy-shell befeast.zecori <open|close|toggle|refresh|site>`; `site`
  opens the web app the same way as the footer link.

## Files

- `Panel.qml` — the bar button and the panel.
- `zecori-fetch` — reads the token file (refused unless owner-only), calls `/api/widget`, prints one JSON
  document; every failure is `{"error": …, "status": …}` so the panel can show it.
  The token is handed to curl through its config on stdin, never as an argument.
- `assets/zecori-mark.png` — the Zecori portrait cut out of its background, for the hero.
- `assets/zecori-glyph-coin.svg`, `assets/zecori-glyph-face.svg` — the bar marks, white on
  transparent; the bar tints them with its own foreground colour (urgent when a limit is out),
  like every other bar icon.
