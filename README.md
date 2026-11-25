# Claude Usage

A GNOME Shell extension that shows your Claude plan usage limits in the top bar.

- The panel shows your 5-hour session and weekly usage, e.g. `✳ 5h 42% · 7d 18%`.
  It turns yellow at 70% and red at 90%.
- With several accounts it shows each one as `label 5h/7d`, e.g. `✳ work 42%/18%  personal 5%/2%`.
- Click it for a breakdown: session (5h), weekly (all models), and weekly Opus / Sonnet
  and extra usage when your plan has them. Each has a progress bar and its reset time.
- Refreshes every minute and whenever you open the menu.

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

## Privacy

The token is read from disk on each refresh and sent only to `api.anthropic.com`.
Nothing is stored or sent anywhere else.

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
