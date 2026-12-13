# Claude Usage

A GNOME Shell extension that shows your Claude plan usage limits in the top bar.

- The panel shows your 5-hour session and weekly usage, e.g. `✳ 5h 42% · 7d 18%`.
  It turns yellow at 70% and red at 90%.
- With several accounts it shows each one as `label 5h/7d`, e.g. `✳ work 42%/18%  personal 5%/2%`.
- Click it for a breakdown: session (5h), weekly (all models), and weekly Opus / Sonnet
  and extra usage when your plan has them. Each has a progress bar and its reset time.
- Refreshes every minute and whenever you open the menu.
- The menu also shows the tokens your Claude Code sessions on this computer used: the current 5-hour
  session, today, the current week and lifetime, with what they would have cost at API list prices
  (see [Token totals](#token-totals)).

## Requirements

- [Claude Code](https://claude.com/claude-code), logged in with a Claude subscription (`claude`, then `/login`).
  The extension reads the OAuth token Claude Code saves in `~/.claude/.credentials.json`.
  It does not refresh the token itself; if it expires, open Claude Code once.
- GNOME Shell 46–48. Tested on GNOME Shell 46 (Ubuntu 24.04).

## Multiple accounts

Every `~/.claude` and `~/.claude-<name>` directory with a claude.ai login is picked up automatically
(the directories you use with `CLAUDE_CONFIG_DIR`). Accounts that are logged out appear only in the menu.
A token lasts a few hours, so an account you have not used for a while turns grey with a ⚠ and keeps its last
numbers until you open Claude Code on it.

Labels default to `<name>`, or `default` for `~/.claude`. To rename or hide accounts, create
`~/.config/claude-usage/labels.json` (`null` hides):

```json
{".claude": "work", ".claude-old": null}
```

## Long-lived tokens (`claude setup-token`)

If you run Claude Code with `CLAUDE_CODE_OAUTH_TOKEN` set to a 1-year token from `claude setup-token`,
`.credentials.json` has no usable token, so the account shows "run /login". That token only has the
`user:inference` scope, and the usage endpoint needs `user:profile`. To cover it, point the extension at the
token file in `~/.config/claude-usage/tokens.json`:

```json
{".claude-jay": "~/.config/claude-accounts/jay.token"}
```

When there is no valid Claude Code login for that directory, the extension sends a 1-token Haiku message with
the token and reads the 5-hour and weekly utilization from the `anthropic-ratelimit-unified-*` response headers.
Each call spends a tiny bit of the account's quota, so it runs at most every 5 minutes. Only the session and
weekly limits are available this way, not the per-model weekly limits.

## Token totals

Claude Code writes every session to `<config dir>/projects/**/*.jsonl`, and each reply in it records its
token use. The extension adds those up per account, by kind (input, output, cache write, cache read) and by
model. Each reply is counted once, even when it is written on several lines or copied into a resumed session.

- **This computer only.** Sessions on other machines and claude.ai chats are not included.
- **Lifetime** starts at the oldest transcript Claude Code still had when the extension first ran
  (it deletes transcripts after 30 days by default). From then on the totals are kept in
  `~/.local/share/claude-usage/<config dir>.json`, so they survive that cleanup.
- **≈ $** is what the same tokens would cost on the Claude API at list prices (`pricing.js`), not what you pay
  for your plan. Models without an API price (other providers, local models) count tokens but no cost, marked `+`.
- The logs are read by a separate `gjs` process (`scan-cli.js`), which reads only what was added since the
  last minute, so GNOME Shell never parses them itself. The first scan of a large history takes a second or two.

## Privacy

Tokens are read from disk on each refresh and sent only to `api.anthropic.com`.
Nothing is sent anywhere else; the only thing stored is the token ledger above, on this computer.

## Install

```sh
git clone https://github.com/iam-shanmukha/gnome-claude-usage.git
cd gnome-claude-usage
make install
```

On Wayland, log out and back in, then enable it:

```sh
gnome-extensions enable claude-usage@iam-shanmukha.github.io
```

## Tweaking

The refresh interval, bar width and which limits are shown are constants at the top of `extension.js`.
Colours are in `stylesheet.css`.

## Disclaimer

Unofficial and not affiliated with Anthropic. It uses the same usage endpoint Claude Code's `/usage`
command uses, which is undocumented and may change.

## License

GPL-2.0-or-later
