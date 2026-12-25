# cc-starship

**A colorful, informative status bar for Claude Code, and a matching prompt for your terminal.**
Both are drawn by [Starship](https://starship.rs). One small program installs everything,
switches looks, and uninstalls cleanly, on macOS and Windows.

![The Claude Code status bar and the shell prompt, Fusain look](docs/images/hero.png)

- **See what matters while you work:** model, effort, branch, lines changed, how much of the
  context window is used, and your 5-hour and 7-day limits with their reset times.
- **The same look in your terminal**, with your Claude usage right in the prompt.
- **15 looks**, previewed live before you pick one.
- **Turnkey:** installs or updates Starship and a Nerd Font for you. Nothing to configure by hand.
- **Undo is real:** uninstall puts back every file it touched, byte for byte.

---

## Contents

- [Install](#install)
- [Updating](#updating)
- [The control panel](#the-control-panel)
- [Looks](#looks)
- [Reading the status bar](#reading-the-status-bar)
- [Add-ons](#add-ons)
- [Command line](#command-line)
- [What it changes, and how uninstall works](#what-it-changes-and-how-uninstall-works)
- [Speed](#speed)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## Install

1. **Get the program for your computer**: the file someone sent you, or the one from the
   [Releases](../../releases) page (or build it, see [Development](#development)):

   | Computer | File |
   |---|---|
   | Mac with Apple silicon (M1 and later) | `cc-starship-aarch64-apple-darwin` |
   | Mac with Intel | `cc-starship-x86_64-apple-darwin` |
   | Windows (64-bit) | `cc-starship-x86_64-pc-windows-msvc.exe` |

2. **Run it from your terminal**, with no arguments.

   **macOS** (Terminal, iTerm, Ghostty or cmux):

   ```sh
   cd ~/Downloads
   chmod +x cc-starship-aarch64-apple-darwin
   ./cc-starship-aarch64-apple-darwin
   ```

   The Mac files are signed with a Developer ID and notarized by Apple (from 1.7.0 build 67), so
   macOS runs them as downloaded. The first run checks with Apple online.

   **Windows** (Windows Terminal or PowerShell):

   ```powershell
   cd $HOME\Downloads
   .\cc-starship-x86_64-pc-windows-msvc.exe
   ```

   If SmartScreen warns you, choose *More info → Run anyway*.

3. **Pick a look with the arrow keys and press Enter.** The program installs itself, Starship
   and your chosen look.
4. **Open a new terminal tab and restart Claude Code.** That's it.

To change the look later, run `cc-starship` in a new terminal tab: the installer puts it on your
PATH in zsh and PowerShell. In the tab you installed from, in cmd.exe or Git Bash, or in bash on a
Mac (whose tabs read `~/.bash_profile`, not the `~/.bashrc` the installer sets up), use the full path:

```sh
~/.local/share/cc-starship/bin/cc-starship                  # macOS
```

```powershell
& "$env:LOCALAPPDATA\cc-starship\bin\cc-starship.exe"      # Windows (PowerShell)
```

## Updating

Once a day, in the background, the program checks GitHub for a newer release. When there is one,
the status bar's third line ends with **cc-starship 1.2.0** (say), and the control panel's header
and `cc-starship status` say it too. The check never slows the status bar: it reads the saved answer, and the check runs
on its own. Turn it off in Components → *Check for updates*, or with `cc-starship prefs updates off`.

To update, open the panel (`cc-starship`): it asks *Update cc-starship 1.6.0 → 1.7.0 now?* and
**Enter** or **y** says yes; any other key says no. It downloads the release for your computer,
checks it and installs it; your look and settings stay. The
panel then reopens in the new version. Enter on Components → *Check for updates* looks at GitHub right
away, says when you have the newest, and otherwise offers the update the same way; and from a script `cc-starship update` does it without asking (it only updates an existing
install). The status bar keeps running while the program is swapped (Windows too) and picks up the
new one on its next run. Opening a newer downloaded file also offers to install it.

**What the update checks.** Each release from 1.7.0 build 67 carries `SHA256SUMS.txt.sig`: a signature
of its version and its `SHA256SUMS.txt`, made with a key that never leaves the maintainer's Mac. Its
public half is built into cc-starship. The update installs nothing unless that signature checks out for
the version it is installing, that version is newer than the running one, and the downloaded file matches
its line in `SHA256SUMS.txt`. So a changed release, or an old one served again under a new number (a
stolen GitHub token, say), is refused. The check is done by the program you update *from*: an update
started by 1.7.0 build 66 or older still checks only the SHA-256. The Mac files are also signed with a
Developer ID and notarized by Apple. To check a download yourself (`cc-starship --version` shows the build):
`shasum -a 256 -c SHA256SUMS.txt`, and on a Mac `codesign -dv cc-starship-aarch64-apple-darwin`.
The Windows file has no Authenticode signature yet, so SmartScreen may still warn once.

## The control panel

Run with no arguments, the program opens a keyboard control panel. **Tab** switches between
its two screens.

**Looks**: every look at once, each with a swatch of its colors; the arrow keys browse them,
and the whole panel takes on the colors of the look under the cursor. Below, a live preview of
both the status bar and the prompt, explained part by part (**E** hides the explanations, **A** switches the preview to a high-usage sample, to see that look's warning chips). **Enter** installs with that look, or
switches to it. **U** uninstalls.

![The Looks screen with the preview and explanations](docs/images/panel-looks.png)

**Components**: **Space** switches each part on or off, and changes apply right away. Before
installing, it chooses what gets installed. Here you also update or remove Starship, install a
Nerd Font, choose the language (English or Québécois French) and clock (24 h or 12 h) for
reset times, and whether to check for updates.

![The Components screen with every part and add-on](docs/images/panel-components.png)

**Q** or **Esc** quits without changing anything. Run the panel from the terminal you normally
use: the preview shows exactly what that terminal and its font will draw.

## Looks

Fifteen looks, chosen for contrast and for colors that stay distinct from each other. Six of them:

![Six looks: Fusain, Rainbow, Nord, Tokyo Night, Synthwave, Ember](docs/images/presets.png)

All fifteen: **Fusain** (the author's own warm charcoal grays, and the default), Rainbow, Sunset,
Autumn, Ocean, Jewel, Mocha, Nord, Berry, Tidepool, Synthwave, Neon, Ice, Ember, Tokyo Night.
The status bar and the prompt always change together.

## Reading the status bar

| Line | Shows |
|---|---|
| 1 | model · effort level · Claude Code version · signed-in account |
| 2 | folder · branch or worktree (↑ ahead, ↓ behind, `*` uncommitted, `󰙅 2 more` when the repo has other worktrees) · lines added/removed · session time |
| 3 | context used and its limit, tokens and cost, the prompt cache when it runs out · 5-hour limit · 7-day limit, each with its reset time · a newer cc-starship, when there is one (see [Updating](#updating)) |

Reset times read naturally and stay short: today shows the time (`2:38AM`), another day this week
its weekday (`Tue 1:08AM`), later the date (`Oct 30 6PM`). In French: `mar. 1h08`, `30 oct. 18h`.

**The cost is Claude Code's own figure** (`cost.total_cost_usd`), priced with the rates built into
Claude Code: on a plan that's neither your usage nor a bill. If a local budget hub keeps session
figures in `~/.config/agent-budget/` (`sessions/<session id>.json` plus a `scan.json` heartbeat),
line 3 shows the hub's figure instead: `(≈4.2 pts)` on a plan (1 point = 1% of the 7-day limit, two decimals below one point), or
`($458.40 API credits)` for a session signed in with an API key. `≥` replaces `≈` (or comes before the
`$`) when the hub's last scan is late. While the hub hasn't priced the session, it shows
`(Claude Code $737.88)`. Without that folder nothing changes.

**The context percentage counts to where Claude Code compacts the conversation**, not to the model's full
window: `34% of 400K · 136.0K` is 136,000 tokens used of the 400,000 it compacts at (Claude Code 2.1.336
or newer). Claude Code doesn't send that limit. A limit you set with `/autocompact` shows from the start;
otherwise the bar works it out from the percentage and the tokens, and shows it once a single round number
fits: by a fifth full at the latest, often sooner. A limit set only for one launch (`--autocompact`) or
one project, and not a multiple of 50K, can stay hidden, or show as a nearby round number.

**The prompt cache shows only when it matters** (Claude Code 2.1.251 or newer). Claude Code keeps the
conversation cached for a while after each reply: an hour on a plan, 5 minutes past the plan's limit or
with an API key. A message sent within that time reads it from the cache, which uses far less of your
limits. Line 3 adds `cache 8m` in the last 10 minutes (the last minute of a 5-minute cache), then
`cold: re-reads 136.4K`: the tokens your next message sends again in full. While the cache is fresh,
nothing shows.

**The effort level** has the names and symbols of Claude Code's `/effort`: `○ low`, `◐ medium`,
`● high`, `◉ xhigh`, `◈ max`. Ultracode isn't a level: since Claude Code 2.1.284 it's a separate switch
that works at any level. Claude Code doesn't tell status bars whether it's on, so the bar can't show it;
Claude Code shows its own `ultracode` tag above the input box.

**Percentages are chips** with powerline arrows at both ends, so they flow with the bar. Below
70% the chip is a calm shade of its segment. **Warnings stand out:** at 70% it turns amber, at 90%
red with ▲. Where amber or red would nearly match the segment's own color (Nord's yellow 5-hour
segment, say), the chip is a deep shade of that segment with amber or red text instead. In the
control panel, **A** previews any look with its warnings showing.

![Red chip for context at 92%, amber chip for the 5-hour limit at 74%](docs/images/warnings.png)

**Narrow windows** keep the essentials: each line drops its least useful parts first.

![The status bar fitted to a narrow window](docs/images/narrow.png)

The shell prompt shows your 5-hour and 7-day usage too (`✻ 5h 42% · 7d 23%`), saved by the
status bar whenever a session's numbers change (an idle session redrawing its old numbers doesn't
put them back). A plan with no 5-hour limit (Ultra, since November 2026) shows
the 7-day alone (`✻ 7d 23%`).

**Several Claude accounts** (one `CLAUDE_CONFIG_DIR` each): limits are per account, so each
account's numbers are saved in their own file in the install folder: `usage` for the stock
`~/.claude`, `usage-<name>` for `~/.claude-<name>`, `usage-<8 hex>` for any other folder. The
prompt and *Usage for Claude* read the file of the account they run under; a shell that has no
`CLAUDE_CONFIG_DIR` and no file of its own (you only use a profile) shows the most recently updated account.

## Add-ons

Each is a switch on the Components screen, on by default.

**Usage for Claude.** Lets Claude itself see your context, 5-hour and 7-day numbers (with reset
times and time left), so it can pace long work without you relaying them. It is a Claude Code
`UserPromptSubmit` hook. **It costs about 70 tokens on each prompt it speaks up on**, and the
panel says so before you switch it on. *Send usage to Claude* sets when it starts: every prompt,
or only once context, 5h or 7d reaches 50, 70 or 90% (the default is 50%). Below that it sends
nothing and costs nothing. Restart Claude Code after switching it on.
With the budget hub described under the status bar, the hook also passes on the hub's open red
flags for the session's project, one line each (`⚑ budget: review running 2.4× its usual rate, 3.1
of 5 points today`), whatever the 50/70/90% setting says. Each flag goes out once per session and
again only when it gets worse; nothing goes out while the hub's last scan is late.

**Shell memory.** A new tab that opens in your home folder goes back to the last folder you
`cd`'d into, and your history keeps one copy of each command (the newest). Works in zsh and
PowerShell. Tabs that start somewhere specific (restored windows, "Open in Terminal") stay
where they are. Shells run by agents or one-off commands (`ssh host cmd`, `pwsh -Command`) are
left alone. In zsh, a command typed with a leading space stays out of both your history and the
remembered folder: agents that start commands in terminal tabs (a watch loop, a `claude` launch)
should begin them with a space. With the shell prompt switched off, it keeps working with the
shell's own prompt.

**Terminal settings.** The same font and keys everywhere: JetBrainsMono Nerd Font, size 14,
and Option working as Alt in cmux and Ghostty. In Windows Terminal it becomes the default font
for every profile. The font is installed if missing (if the download fails, everything else
still installs; get the font later from Components → Nerd Font).

**oh-my-posh.** If it still starts in a profile or draws your status line, install and `status`
say so: two prompt engines conflict, and Starship draws the same kind of prompt about 3× faster.

## Command line

Everything the panel does, for scripts or remote machines:

```sh
cc-starship install [--preset NAME] [--no-starship-update] [--no-hook]
cc-starship update                          # download the newest release, check its SHA-256, install it
cc-starship theme [NAME]                    # switch look, or show the current one
cc-starship components [bar|shell|usage|hook|memory|terminal] [on|off]
cc-starship prefs [language auto|en|fr-CA] [clock auto|24h|12h] [hook-from 0|50|70|90] [updates on|off]
cc-starship status                          # version, parts, Starship, Nerd Fonts, notes
cc-starship --version                       # the line to quote in a bug report, e.g. cc-starship 1.3.0 (52 · 1a2b3c4) release · macOS 27.3 arm64
cc-starship font list | install ID | remove ID
cc-starship starship update | remove
cc-starship presets | preview [NAME]
cc-starship uninstall
```

`--no-starship-update` keeps the install fully offline when Starship is already there.

## What it changes, and how uninstall works

Before touching a file, install records what was there: the file itself, a link, or nothing.
Uninstall, or switching a part off, uses that record.

| What | Where | Uninstall |
|---|---|---|
| the program, generated configs, backups | `~/.local/share/cc-starship` (Windows: `$env:LOCALAPPDATA\cc-starship`) | removed |
| shell prompt config | `~/.config/starship.toml` | your previous file or link, byte for byte |
| Claude Code `statusLine` and usage hook | `~/.claude/settings.json` | only these taken out; anything else you changed since is kept, your own hooks are never touched |
| the `cc-starship` command | `~/.zshrc` (and `~/.bashrc` when bash is your shell), or each PowerShell `$PROFILE`: the program's folder added at the end of PATH, so it never hides a command of yours (a Starship the installer downloaded there is reachable too, after yours) | the block removed |
| Starship start-up line, only if missing | `~/.zshrc`, or each PowerShell `$PROFILE` | the added block removed |
| shell memory | the same profiles, in a block of its own | the block removed |
| Windows PowerShell's script setting, only when it blocks scripts (a new Windows account does, so no profile would run) | your account's execution policy, set to `RemoteSigned` (PowerShell 7's default) | your previous setting, unless you changed it since |
| terminal font and keys | cmux `config.ghostty`, `~/.config/ghostty/config`; Windows Terminal `settings.json` | the block removed; Windows Terminal's face and size put back |
| Nerd Fonts this app installed | your fonts folder (Windows: per user, no admin needed) | removed |
| Starship itself, if missing or outdated | updated through brew, winget or Scoop when they installed it; otherwise the latest release is downloaded into the program folder and its checksum verified | the downloaded one goes with the program folder; one from brew, winget or Scoop stays (`cc-starship starship remove` removes it) |

Settings files with comments are never rewritten: the program stops and says so instead.

## Speed

Measured on real machines. The status bar runs every time Claude Code refreshes, and the prompt
parts run on every command.

| | M1 Pro Mac | M5 Ultra Mac | Windows 11 PC |
|---|---|---|---|
| status bar render | 59 ms | 34 ms | 147 ms |
| usage in the prompt | 28 ms | 20 ms | 65 ms |
| usage for Claude (per message you send) | 39 ms | 27 ms | 85 ms |
| shell memory at tab start | no measurable cost | +6 ms | no measurable cost |

For comparison, the oh-my-posh status bar this replaced took about 94 ms on the M5 Ultra Mac.

## Troubleshooting

- **macOS says the program "cannot be opened" or "is damaged":** a file older than 1.7.0 build 67
  isn't notarized. Run `xattr -c cc-starship-aarch64-apple-darwin` (or download the current release), then
  try again.
- **Windows: the first new tab after installing takes a few seconds:** Windows checks a newly
  downloaded program once. The next tabs open at the usual speed.
- **Boxes or `?` instead of icons:** your terminal's font isn't a Nerd Font. Install one from
  Components → Nerd Font, then choose it in your terminal's settings (or switch on
  *Terminal settings*). macOS Terminal.app's default font has no icons.
- **`cc-starship: command not found`:** open a new tab (the tab you installed from keeps its old
  PATH). Installed before 1.4.0? Run the new download once to update. In cmd.exe, Git Bash or bash
  on a Mac, use the full path from [Install](#install).
- **The shell prompt shows old usage numbers:** an old Claude Code session redraws the numbers of
  its own last request. Since 1.3.5 only a change is saved; restarting sessions started before a
  plan change clears them.
- **Nothing changed in Claude Code:** restart it. The status bar updates within a minute, but
  hooks are read only when Claude Code starts.
- **Windows Terminal still shows the old font:** close and reopen it after a new font is installed.
- **"settings.json has comments or trailing commas":** remove them and run install again. Claude
  Code accepts them, but the file can't be safely rewritten with them.
- **An install from the old name (starship-statusline) is found:** the message gives the exact
  command to remove it first. Run that, then install again.

## Development

Written in TypeScript for [Deno](https://deno.com). `deno compile` turns it into one
self-contained program per platform.

```sh
deno task test     # the tests, including install/uninstall round trips in a scratch home
deno task build    # dist/: macOS arm64 and x64, Windows x64
deno task release  # build, then sign + notarize the Mac files, SHA256SUMS.txt and its .sig (maintainer's Mac)
python3 bench.py   # this status bar vs the oh-my-posh one (needs a build)
scripts/screenshots/make.sh   # regenerates docs/images from the real program (macOS)
scripts/conpty/run.sh -k scripts/conpty/keys/smoke-panel.keys --all   # drives the panel on a Windows PC over SSH
```

| Path | Holds |
|---|---|
| `src/main.ts` | the command line |
| `src/tui.ts` | the control panel |
| `src/engine.ts` | install, switch and uninstall, with the manifest of prior state |
| `src/statusline.ts` | the status bar: Claude Code's JSON → Starship |
| `src/hook.ts` · `src/memory.ts` · `src/terminal.ts` | the add-ons |
| `src/starship.ts` · `src/fonts.ts` | Starship and Nerd Font install, update and removal |
| `src/selfupdate.ts` · `src/signing.ts` · `scripts/release.ts` · `scripts/codesign.ts` | the in-app update, release signatures, the release build, Developer ID signing |
| `templates/` · `presets/` | Starship templates and the 15 looks; `deno task gen` embeds them |

Looks come from `scripts/import_ps1_themes.py`. `scripts/preset_metrics.py` prints contrast and
separation numbers for each. Nerd Font glyphs in the sources are written as `\u{...}` escapes,
because raw glyphs are invisible in most editors and easily lost.

The screenshots run the real program in a throwaway demo home (sample project, `you@example.com`,
offline), render its output to HTML and snapshot it with WebKit.

## License

cc-starship is free software: you can use it, study it, change it and share it under the terms of
the [GNU General Public License, version 3 or later](LICENSE). Any copy you share, changed or not,
must stay under the same license, with its source and this notice.

Copyright (C) 2026 iFredOS

It installs or uses other projects under their own licenses: [Starship](https://starship.rs) (ISC),
[Nerd Fonts](https://www.nerdfonts.com) (SIL Open Font License), and the [Deno](https://deno.com)
runtime built into each program (MIT).
