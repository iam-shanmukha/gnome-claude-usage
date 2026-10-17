# Claude Usage

A GNOME Shell extension that shows your Claude plan usage limits in the top bar.

- The panel shows your 5-hour session and weekly usage, e.g. `✳ 5h 42% · 7d 18%`.
  It turns yellow at 70% and red at 90%.
- Click it for a breakdown: session (5h), weekly (all models), and weekly Opus / Sonnet
  and extra usage when your plan has them. Each has a progress bar and its reset time.
- Refreshes every minute and whenever you open the menu.

## Requirements

- [Claude Code](https://claude.com/claude-code), logged in with a Claude subscription (`claude`, then `/login`).
  The extension reads the OAuth token Claude Code saves in `~/.claude/.credentials.json`.
  It does not refresh the token itself; if it expires, open Claude Code once.
- GNOME Shell 46–48. Tested on GNOME Shell 46 (Ubuntu 24.04).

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
