# cc-starship: working notes

## Docs stay current, without being asked

Any change people can see or do (a command, an option, a panel row, the status bar, install or uninstall
behavior) updates the README in the same commit:

- `README.md`: the section describing it, the command list, the "What it changes" table, Troubleshooting when
  testing turned up a trap.
- `docs/images/`: run `scripts/screenshots/make.sh` (needs `deno task build` first) when the panel or the bar
  looks different, then look at the PNGs before committing.
- `tests/docs_test.ts` catches drift between the help text and the README (commands, choices, number of looks,
  images). It runs with `deno task test`; never weaken it to make it pass.

## Release checklist

1. `VERSION` in `src/version.ts` (semver: fixes → patch, features → minor).
2. `deno fmt`, `deno lint`, `deno task test` (all green), docs per above.
3. A code review of the changes since the last release (an Opus subagent), its findings fixed, before anything
   is published (owner, 2026-12-08).
4. Commit, then `deno task release` from the clean tree. It builds, signs the Mac binaries (Developer ID,
   hardened runtime) and notarizes them, runs each one, writes SHA256SUMS.txt and signs it
   (SHA256SUMS.txt.sig, the release key on the Studio: `~/.config/cc-starship-release/`, backed up in the
   login keychain). Never skip it or sign by hand: an installed cc-starship refuses a release without a valid
   .sig.
5. `git tag -a vX.Y.Z`, push the tag, `gh release create vX.Y.Z --latest` with the three binaries,
   SHA256SUMS.txt and SHA256SUMS.txt.sig. Notes: what's new, the download table, what was tested, known
   limits. **Never republish a signed version**; bump the patch instead: the signature names the version, not
   the build, so an older signed build of that version could be served again. The one allowed republish was
   1.7.0 build 67, the first signed build (owner, 2026-12-08): `git tag -fa`, a forced tag push, and
   `gh release upload --clobber` for all five assets.
6. Download the assets back with `gh release download` and run `shasum -c`. Check the live .sig with the
   program's own code:
   `deno eval 'import { downloadRelease } from "./src/selfupdate.ts"; console.log(await
   downloadRelease("X.Y.Z", Deno.makeTempDirSync()))'`.
   From the next release on, also update a machine through the panel (its updater checks the signature).
7. Update your own installed copies (on Windows, copy the new exe under a `cc-starship-…` name and run
   `install --no-starship-update`; the running program can't replace itself by name).

Anything touching install, uninstall or a shell profile gets tested on a clean machine first: a fresh user
account or VM on each OS (a clean macOS is one `tart clone` away), with every file of the account compared
before and after. `scripts/conpty/run.sh` drives the panel on a Windows PC over SSH.

## Test builds don't raise firewall alerts (owner, 2026-12-24)

Little Snitch asks about every program it hasn't seen. `deno task build` signs the Mac binaries with the
Developer ID (scripts/codesign.ts), under the same identity as the installed program: never run an unsigned
one that uses the network. Test installs that go online live in one fixed folder,
`~/test-rigs/cc-starship/home/` (emptied before each run), never a new temp folder per run.

## Code

- Nerd Font glyphs are written as `\u{...}` escapes; raw glyphs get lost in edits.
- Tests use their own home and temp folder; never leave test data in a real install.
- Processes that must outlive this program are spawned with `detached: true` (Deno ends the others when it
  exits).
