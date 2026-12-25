import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "node:path";
import { contrast, mix } from "../src/color.ts";
import { allPresets, findPreset } from "../src/presets.ts";
import { buildBar, calmChip, chipFor, compactWindow, contextLimit, readSettings } from "../src/statusline.ts";
import { formatWhen } from "../src/when.ts";
import { bar, barWith, fixture, git, now, payload, plain, stripAnsi, tempDir } from "./helpers.ts";

const CAP_START = "\ue0b6", ARROW = "\ue0b0", CAP_END = "\ue0b4";
const rgb = (hex: string) => hex.match(/\w\w/g)!.map((h) => parseInt(h, 16)).join(";");

Deno.test("full payload shows every segment", () => {
  const out = plain(fixture);
  for (
    const s of [
      "✻ Opus 5.5",
      "◐ medium",
      "\uf02b v2.1.290",
      "\uf007 you@example.com",
      "\uf07b /tmp",
      "\uf440 +156/−23 · \uf017 2h21m",
      "\uf1c0 CTX \u{e0b0} 8% \u{e0b0} of 200K · 15.5K ($1.23)",
      "\uf252 5h \u{e0b0} 42% \u{e0b0}",
      "\uf073 7d \u{e0b0} 13% \u{e0b0}",
    ]
  ) assertStringIncludes(out, s);
  const lines = out.split("\n");
  assertEquals(lines.length, 3);
  for (const line of lines) {
    assert(line.startsWith(CAP_START) && line.includes(ARROW) && line.trimEnd().endsWith(CAP_END), line);
  }
});

Deno.test("minimal payload keeps caps and hides optional segments", () => {
  const out = plain(payload(), { email: "" });
  assertStringIncludes(out, "✻ Opus 5.5");
  assertStringIncludes(out, "CTX \u{e0b0} 0% \u{e0b0} / 0 ($0.00)");
  for (const s of ["5h", "◐", "undefined", "NaN", "\uf007"]) assert(!out.includes(s), s);
  for (const line of out.split("\n")) {
    assert(line.startsWith(CAP_START) && line.trimEnd().endsWith(CAP_END), line);
  }
});

Deno.test("effort shows Claude Code's own names and symbols", () => {
  const symbols = { low: "○", medium: "◐", high: "●", xhigh: "◉", max: "◈" };
  for (const [level, symbol] of Object.entries(symbols)) {
    assertStringIncludes(plain(payload({ effort: { level } })), `${symbol} ${level}`);
  }
});

Deno.test("an effort level this version doesn't know still shows its name", () => {
  assertStringIncludes(plain(payload({ effort: { level: "turbo" } })), "turbo");
});

const limitOf = (tokens: number, pct: number, size = 1_000_000, configured?: number | null) =>
  contextLimit({ total_input_tokens: tokens, used_percentage: pct, context_window_size: size }, configured);

Deno.test("the context limit is worked out from the percentage and the tokens", () => {
  // Real sessions: a 1M model compacting at 400K, at 1M, and at a 200K set with /autocompact.
  assertEquals(limitOf(275_932, 69), 400_000);
  assertEquals(limitOf(89_251, 22), 400_000);
  assertEquals(limitOf(567_572, 57), 1_000_000);
  assertEquals(limitOf(50_222, 25), 200_000);
  assertEquals(limitOf(15_500, 8, 200_000), 200_000);
});

Deno.test("no context limit is shown when several fit, or none", () => {
  assertEquals(limitOf(0, 0), null);
  assertEquals(limitOf(4_000, 1), null, "1% of anything from 267K to 800K");
  assertEquals(limitOf(42_000, 6), null, "750K, but 650K and 700K fit too");
  assertEquals(limitOf(90_000, 9), null, "950K and 1M both fit");
  assertEquals(limitOf(70_000, 45), null, "155K: no round number fits, and a guess would flicker");
  assertEquals(limitOf(430_000, 100), null, "100% is a ceiling, so it says nothing about the limit");
  assertEquals(contextLimit({}), null);
  assertEquals(contextLimit({ total_input_tokens: null, used_percentage: null }), null);
});

Deno.test("as a session grows, a round limit is never shown wrong, and shows from a fifth full", () => {
  for (const size of [200_000, 1_000_000]) {
    for (let limit = 100_000; limit <= size; limit += 50_000) {
      for (let tokens = 1_000; tokens < limit; tokens += 500) {
        const pct = Math.round(tokens * 100 / limit), shown = limitOf(tokens, pct, size);
        assert(shown === null || shown === limit, `${limit} of ${size}: ${tokens} tokens showed ${shown}`);
        if (pct > 20 && pct < 100) assertEquals(shown, limit, `${limit} of ${size}: hidden at ${pct}%`);
      }
    }
  }
});

Deno.test("a limit set with /autocompact shows from the start, whatever it is", () => {
  assertEquals(limitOf(70_000, 45, 1_000_000, 155_000), 155_000);
  assertEquals(limitOf(12_000, 3, 1_000_000, 400_000), 400_000);
  assertEquals(limitOf(20_000, 10, 200_000, 500_000), 200_000, "capped at the model's window");
  assertEquals(limitOf(275_932, 69, 1_000_000, 700_000), 400_000, "a setting something else overrides");
});

Deno.test("the auto-compact window is the variable's, else the model's own, else the one for every model", () => {
  const settings = {
    autoCompactWindow: 300_000,
    modelSettings: { "claude-opus-5-5": { autoCompactWindow: 250_000 } },
  };
  assertEquals(compactWindow(settings, "claude-opus-5-5"), 250_000);
  assertEquals(compactWindow(settings, "claude-opus-5-5[1m]"), 250_000);
  assertEquals(compactWindow(settings, "claude-haiku-5-5"), 300_000);
  assertEquals(compactWindow(settings, "claude-opus-5-5", "200000"), 200_000);
  assertEquals(compactWindow(settings, "claude-opus-5-5", "180k"), 180_000);
  assertEquals(compactWindow(settings, "claude-opus-5-5", "1M"), 1_000_000);
  assertEquals(compactWindow(settings, "claude-opus-5-5", "200"), 100_000, "Claude Code's minimum");
  for (const ignored of ["abc", "auto", "0", ""]) {
    assertEquals(compactWindow(settings, "claude-opus-5-5", ignored), 250_000, `"${ignored}" is ignored`);
  }
  assertEquals(compactWindow({ modelSettings: { m: { autoCompactWindow: "auto" } } }, "m"), null);
  assertEquals(compactWindow({}, undefined), null);
  assertEquals(compactWindow(null, "m"), null);
  assertEquals(readSettings(join(tempDir(), "none.json")), {});
});

Deno.test("the context limit goes before the reset times when the window is narrow", () => {
  const j = payload({
    context_window: { used_percentage: 34, total_input_tokens: 136_000, context_window_size: 1_000_000 },
    rate_limits: { five_hour: { used_percentage: 42, resets_at: now() + 5400 } },
  });
  const line3 = (columns?: number) => plain(j, { columns }).split("\n")[2];
  assertStringIncludes(line3(), "34% \u{e0b0} of 400K · 136.0K ($0.00)");
  const narrow = line3([...line3()].length - 1);
  assertStringIncludes(narrow, "34% \u{e0b0} / 136.0K ($0.00)");
  assert(/5h . 42% . \S/.test(narrow), narrow);
});

const cached = (left: number | null, extra: Record<string, unknown> = {}) =>
  payload({
    context_window: { used_percentage: 34, total_input_tokens: 136_000, context_window_size: 1_000_000 },
    rate_limits: { seven_day: { used_percentage: 38, resets_at: now() + 2 * 86400 } },
    prompt_cache: {
      warm: left !== null && left > 0,
      caching_observed: true,
      ttl: "1h",
      expires_at: left === null ? null : now() + left,
      recache_tokens_if_cold: 136_400,
      ...extra,
    },
  });
const cacheLine = (j: unknown, columns?: number) => plain(j, { columns }).split("\n")[2];

Deno.test("prompt cache: nothing while it's fresh, a countdown in its last 10 minutes", () => {
  for (const left of [3600, 660]) assert(!/cache|cold/.test(cacheLine(cached(left))), `${left}s left`);
  assertStringIncludes(cacheLine(cached(500)), "($0.00) · \uf06d cache 8m");
  assertStringIncludes(cacheLine(cached(20)), "\uf06d cache 1m");
  const short = (left: number) => cacheLine(cached(left, { ttl: "5m" }));
  assert(!/cache|cold/.test(short(240)), "a 5-minute cache isn't a countdown all the time");
  assertStringIncludes(short(50), "\uf06d cache 1m");
});

Deno.test("prompt cache: once cold, how much the next message re-reads", () => {
  const cold = "\uf2dc cold: re-reads 136.4K";
  assertStringIncludes(cacheLine(cached(-60)), `($0.00) · ${cold}`);
  assertStringIncludes(cacheLine(cached(-1, { warm: true })), cold, "expired since Claude Code sent it");
  assertStringIncludes(cacheLine(cached(null)), cold, "the last response used no cache");
});

Deno.test("prompt cache: nothing when Claude Code doesn't know, or doesn't say", () => {
  const nothing = (j: unknown) => {
    const line = cacheLine(j);
    assert(!/cache|cold|NaN|null|undefined/.test(line), line);
  };
  nothing(cached(-60, { caching_observed: false }));
  nothing(cached(-60, { recache_tokens_if_cold: null })); // right after a compaction
  nothing(payload({ prompt_cache: {} }));
  nothing(payload());
});

Deno.test("prompt cache: in a narrow window it goes after the limit and before the reset times", () => {
  const j = cached(-60), full = [...cacheLine(j)].length;
  const noLimit = cacheLine(j, full - 1);
  assert(!noLimit.includes("of 400K") && noLimit.includes("cold: re-reads"), noLimit);
  const noCache = cacheLine(j, [...noLimit].length - 1);
  assert(!noCache.includes("cold") && /7d . 38% . \S/.test(noCache), noCache);
});

Deno.test("model names lose the context suffix", () => {
  const out = plain({ model: { display_name: "Opus 4.7 (1M context)" } });
  assertStringIncludes(out, "✻ Opus 4.7 ");
  assert(!out.includes("context"));
});

Deno.test("reset times follow the chosen language and clock", () => {
  const soon = now() + 2 * 3600, later = now() + 3 * 86400;
  const limits = payload({
    rate_limits: {
      five_hour: { used_percentage: 1, resets_at: soon },
      seven_day: { used_percentage: 23, resets_at: later },
    },
  });
  for (const prefs of [{ language: "en", clock: "12h" }, { language: "fr-CA", clock: "24h" }] as const) {
    const out = plain(limits, { prefs });
    const when = (t: number) => formatWhen(new Date(t * 1000), new Date(), prefs);
    assertStringIncludes(out, `5h \u{e0b0} 1% \u{e0b0} ${when(soon)}`);
    assertStringIncludes(out, `7d \u{e0b0} 23% \u{e0b0} ${when(later)}`);
  }
});

Deno.test("a spent 5-hour window reads Extra", () => {
  const out = plain(
    payload({ rate_limits: { five_hour: { used_percentage: 100 }, seven_day: { used_percentage: 40 } } }),
  );
  assertStringIncludes(out, "\uf252 5h \uf071 Extra");
});

Deno.test("70%+ shows an amber chip, 90%+ a red chip with ▲, then the segment colors return", () => {
  const out = bar(
    payload({
      context_window: { used_percentage: 95 },
      rate_limits: { five_hour: { used_percentage: 75 }, seven_day: { used_percentage: 10 } },
    }),
    { preset: "fusain" },
  );
  const gray = JSON.parse(Deno.readTextFileSync(new URL("../presets/presets.json", import.meta.url)))
    .find((p: { id: string }) => p.id === "fusain");
  const seg = gray.bar.lines[2][0];
  // Right-pointing arrows at both ends: segment into chip, then chip back into the segment.
  const chip = (bg: string, text: string, segBg: string) =>
    `\x1b[48;2;${rgb(bg)}m\x1b[38;2;${rgb(segBg)}m\u{e0b0}\x1b[38;2;${
      rgb("#1d2021")
    }m\x1b[1m ${text} \x1b[22m` +
    `\x1b[48;2;${rgb(segBg)}m\x1b[38;2;${rgb(bg)}m\u{e0b0}`;
  assertStringIncludes(out, chip("#fb4934", "▲95%", seg.bg));
  assertStringIncludes(out, chip("#fabd2f", "75%", gray.bar.lines[2][1].bg));
  assert(!out.includes(`${rgb("#fabd2f")}m\x1b[38;2;${rgb("#1d2021")}m\x1b[1m 10%`));
  // After the red chip, the context segment's own background and text color come back.
  assertStringIncludes(out, `\u{e0b0}\x1b[48;2;${rgb(seg.bg)}m\x1b[38;2;${rgb(seg.fg)}m`);
  assertStringIncludes(stripAnsi(out), "CTX \u{e0b0} ▲95% \u{e0b0} / ");
});

Deno.test("accent icons fall back to the segment text when they'd be hard to see", () => {
  const gray = JSON.parse(Deno.readTextFileSync(new URL("../presets/presets.json", import.meta.url)))
    .find((p: { id: string }) => p.id === "fusain");
  const seg = gray.bar.lines[0][0];
  // An accent equal to the model segment's background would be invisible.
  const out = barWith({ ...gray, bar: { ...gray.bar, accent: seg.bg } }, fixture);
  assert(!out.includes(`\x1b[38;2;${rgb(seg.bg)}m✻`), "accent not used");
  assertStringIncludes(out, `\x1b[38;2;${rgb(seg.fg)}m✻`);
});

Deno.test("no branch placeholder outside a repository", () => {
  const out = plain(payload());
  assert(!out.includes("─"), out);
  for (const line of out.split("\n")) assert(line.trimEnd().endsWith(CAP_END), line);
});

Deno.test("branch shows ahead/behind and dirty marks", () => {
  const repo = tempDir();
  git(repo, "init", "-q", "-b", "main");
  Deno.writeTextFileSync(join(repo, "f"), "hi");
  git(repo, "add", "f");
  git(repo, "commit", "-qm", "init");
  Deno.writeTextFileSync(join(repo, "f"), "bye");
  assertStringIncludes(plain(payload({}, repo)), "\ue725 main *");
});

Deno.test("worktrees show their name, not the derived branch", () => {
  const out = plain({
    model: { display_name: "Opus 5.5" },
    workspace: { current_dir: tempDir(), git_worktree: "feature-xyz" },
    worktree: { name: "feature-xyz", branch: "worktree-feature-xyz" },
  });
  assertStringIncludes(out, "\u{f0645} feature-xyz");
  assert(!out.includes("worktree-feature-xyz"));
  const long = "add-a-very-long-worktree-name-for-testing";
  const out2 = plain({
    model: { display_name: "x" },
    workspace: { current_dir: tempDir(), git_worktree: long },
  });
  assertStringIncludes(out2, "…");
  assert(!out2.includes(long));
});

Deno.test("narrow terminals: every line fits, essentials stay", () => {
  for (const columns of [60, 45]) {
    const out = plain(fixture, { columns });
    for (const line of out.split("\n")) assert([...line].length <= columns, `${columns}: ${line}`);
    assertStringIncludes(out, "✻ Opus 5.5");
    assertStringIncludes(out, "CTX \u{e0b0} 8% \u{e0b0}");
  }
  assert(!plain(fixture, { columns: 45 }).includes("you@example.com"));
  assertStringIncludes(plain(fixture, { columns: 200 }), "you@example.com");
});

Deno.test("each segment uses its preset text color", () => {
  // Ember's model segment: gold text on dark brown.
  const out = bar(fixture, { preset: "ember" });
  assertStringIncludes(out, `48;2;${rgb("#2e2018")}`);
  assertStringIncludes(out, `38;2;${rgb("#ffca63")}`);
  assert(stripAnsi(out).includes("✻ Opus 5.5"));
});

/** A real repo on main with a linked worktree beside it, on its own branch. */
function realWorktree() {
  const root = Deno.realPathSync(tempDir());
  const repo = join(root, "app"), wt = join(root, "app-login");
  Deno.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  Deno.writeTextFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  git(repo, "worktree", "add", "-q", "-b", "login-form", wt);
  return { root, repo, wt };
}

/** Line 2 of the bar for a session in `dir` (`extra` goes into `workspace`). */
const line2 = (dir: string, extra: Record<string, unknown> = {}, columns?: number) =>
  plain({ model: { display_name: "x" }, workspace: { current_dir: dir, ...extra } }, { columns }).split(
    "\n",
  )[1];

Deno.test("real worktree, as Claude Code reports it (--worktree / EnterWorktree)", () => {
  const { wt } = realWorktree();
  // The worktree's name, then its real branch (not one Claude Code derived from the name).
  assertStringIncludes(line2(wt, { git_worktree: "app-login" }), "\u{f0645} app-login \u{e725} login-form");
});

Deno.test("real worktree that Claude Code doesn't flag: its own branch still shows", () => {
  const { repo, wt } = realWorktree();
  assertStringIncludes(line2(wt), "login-form");
  const main = line2(repo);
  assertStringIncludes(main, "\u{e725} main");
  assert(!main.includes("login-form"), "the main checkout shows main");
});

/** realWorktree() plus a second linked worktree, and a stale one whose folder is gone. */
function worktreeFamily() {
  const { root, repo, wt } = realWorktree();
  const stale = join(root, "app-old");
  git(repo, "worktree", "add", "-q", "-b", "docs", join(root, "app-docs"));
  git(repo, "worktree", "add", "-q", "-b", "old", stale);
  Deno.removeSync(stale, { recursive: true }); // what git calls "prunable"
  return { repo, wt };
}

Deno.test("other worktrees: counted from the main checkout, stale ones ignored", () => {
  const { repo } = worktreeFamily();
  assertStringIncludes(line2(repo), "main · \u{f0645} 2 more");
});

Deno.test("other worktrees: inside one, the main checkout counts too", () => {
  const { wt } = worktreeFamily();
  const out = line2(wt, { git_worktree: "app-login" });
  assertStringIncludes(out, "\u{f0645} app-login \u{e725} login-form · \u{f0645} 2 more");
});

Deno.test("other worktrees: found from a subfolder; nothing shown when there are none", () => {
  const { repo } = worktreeFamily();
  Deno.mkdirSync(join(repo, "src"));
  assertStringIncludes(line2(join(repo, "src")), "2 more");
  const lone = Deno.realPathSync(tempDir());
  git(lone, "init", "-q", "-b", "main");
  const out = line2(lone);
  assert(!out.includes("more"), out);
});

Deno.test("other worktrees: the count is the first thing a narrow window drops", () => {
  const { repo } = worktreeFamily();
  const wide = line2(repo);
  const columns = [...wide].length; // just too narrow for the full line (plus the bar's margin)
  const narrow = line2(repo, {}, columns);
  assert(!narrow.includes("more"), narrow);
  assertStringIncludes(narrow, "\u{e725} main");
});

Deno.test("a git status worked out once can be passed in (previews of every look reuse it)", () => {
  const out = plain(payload(), { git: { name: "from-cache", marks: " *" } });
  assertStringIncludes(out, "\u{e725} from-cache *");
});

Deno.test("status bar: a newer cc-starship shows at the end of line 3, and is the first thing a narrow window drops", () => {
  const base = {
    preset: findPreset("fusain")!,
    configPath: "",
    starship: "",
    git: { name: "main", marks: "" },
  };
  const wide = buildBar(fixture, { ...base, update: "1.0.2" }).vars;
  assertStringIncludes(wide.CC_L3_4, "cc-starship 1.0.2");
  assertEquals(wide.CC_L3_END4, "1");
  assertEquals(buildBar(fixture, base).vars.CC_L3_4, undefined, "nothing without an update");
  const line3 = (v: Record<string, string>) => Object.entries(v).filter(([k]) => k.startsWith("CC_L3_"));
  for (const columns of [70, 60, 50]) {
    const narrow = buildBar(fixture, { ...base, columns, update: "1.0.2" }).vars;
    const without = buildBar(fixture, { ...base, columns }).vars;
    if (!narrow.CC_L3_4) {
      assertEquals(line3(narrow), line3(without), `${columns}: dropped before anything else`);
    }
  }
  assert(!buildBar(fixture, { ...base, columns: 50, update: "1.0.2" }).vars.CC_L3_4?.includes("cc-starship"));
});

Deno.test("a chip keeps its amber or red on a segment where that stands out", () => {
  assertEquals(chipFor("warn", "#32302f"), { bg: "#fabd2f", fg: "#1d2021" });
  assertEquals(chipFor("crit", "#32302f"), { bg: "#fb4934", fg: "#1d2021" });
});

Deno.test("where amber or red would vanish into the segment, the chip is a deep shade of it", () => {
  // Nord's 5h segment is itself yellow: #ebcb8b at 30%.
  assertEquals(chipFor("warn", "#ebcb8b"), { bg: "#473d2a", fg: "#fabd2f" });
  assertEquals(chipFor("crit", "#f04a38"), { bg: "#481611", fg: "#fb4934" });
});

Deno.test("in every look, every segment of line 3 shows its warning chips", () => {
  for (const p of allPresets()) {
    for (const [slot, { bg }] of p.bar.lines[2].entries()) {
      for (const level of ["warn", "crit"] as const) {
        const chip = chipFor(level, bg);
        const edge = contrast(chip.bg, bg), text = contrast(chip.fg, chip.bg);
        assert(edge >= 1.5, `${p.id} slot ${slot} ${level}: chip vs segment ${edge.toFixed(2)}`);
        assert(text >= 4, `${p.id} slot ${slot} ${level}: text ${text.toFixed(2)}`);
      }
    }
  }
});

Deno.test("on Nord's yellow 5h segment the chip is a deep shade with amber text, and no chip token leaks", () => {
  const out = bar(
    payload({ rate_limits: { five_hour: { used_percentage: 75 }, seven_day: { used_percentage: 10 } } }),
    { preset: "nord" },
  );
  const nord = JSON.parse(Deno.readTextFileSync(new URL("../presets/presets.json", import.meta.url)))
    .find((p: { id: string }) => p.id === "nord");
  const seg = nord.bar.lines[2][1];
  assertStringIncludes(
    out,
    `\x1b[48;2;${rgb("#473d2a")}m\x1b[38;2;${rgb(seg.bg)}m\u{e0b0}\x1b[38;2;${
      rgb("#fabd2f")
    }m\x1b[1m 75% \x1b[22m` +
      `\x1b[48;2;${rgb(seg.bg)}m\x1b[38;2;${rgb("#473d2a")}m\u{e0b0}\x1b[48;2;${rgb(seg.bg)}m\x1b[38;2;${
        rgb(seg.fg)
      }m`,
  );
  // deno-lint-ignore no-control-regex -- the chip's placeholder bytes
  assert(!/[\x00-\x07]/.test(out), "an unresolved chip token");
});

Deno.test("below 70% a percentage is a calm chip: the segment's color a shade toward its text", () => {
  assertEquals(mix("#000000", "#ffffff", 0.2), "#333333");
  const out = bar(
    payload({ rate_limits: { five_hour: { used_percentage: 42 }, seven_day: { used_percentage: 10 } } }),
    { preset: "fusain" },
  );
  const fusain = JSON.parse(Deno.readTextFileSync(new URL("../presets/presets.json", import.meta.url)))
    .find((p: { id: string }) => p.id === "fusain");
  const seg = fusain.bar.lines[2][1];
  const calm = mix(seg.bg, seg.fg, 0.2);
  assertStringIncludes(
    out,
    `\x1b[48;2;${rgb(calm)}m\x1b[38;2;${rgb(seg.bg)}m\u{e0b0}\x1b[38;2;${rgb(seg.fg)}m 42% ` +
      `\x1b[48;2;${rgb(seg.bg)}m\x1b[38;2;${rgb(calm)}m\u{e0b0}`,
  );
  assert(!out.includes("\x1b[1m 42%"), "calm chips aren't bold");
});

Deno.test("a spent 5-hour window keeps its · before the reset time (no chip there)", () => {
  const out = plain(
    payload({
      rate_limits: {
        five_hour: { used_percentage: 100, resets_at: now() + 3600 },
        seven_day: { used_percentage: 40 },
      },
    }),
  );
  assertStringIncludes(out, "\uf071 Extra · ");
});

Deno.test("session time pads its minutes: 13h03m, not 13h3m", () => {
  const at = (ms: number) =>
    plain(
      payload({
        cost: { total_cost_usd: 1, total_lines_added: 1, total_lines_removed: 0, total_duration_ms: ms },
      }),
    );
  assertStringIncludes(at((13 * 60 + 3) * 60e3), " 13h03m");
  assertStringIncludes(at(2 * 3600e3), " 2h00m");
  assertStringIncludes(at(3 * 60e3), " 3m");
});

Deno.test("calm chips: readable on every look, and never closer to the dark terminal than their segment", () => {
  const TERMINAL = "#1d2021";
  for (const p of allPresets()) {
    for (const [slot, seg] of p.bar.lines[2].entries()) {
      const chip = calmChip(seg);
      const where = `${p.id} slot ${slot}`;
      assert(contrast(seg.fg, chip) >= 3, `${where}: text ${contrast(seg.fg, chip).toFixed(2)}`);
      assert(
        contrast(chip, TERMINAL) >= Math.min(contrast(seg.bg, TERMINAL), 1.75),
        `${where}: chip ${contrast(chip, TERMINAL).toFixed(2)} vs segment ${
          contrast(seg.bg, TERMINAL).toFixed(2)
        }`,
      );
    }
  }
});

Deno.test("calm chips: a deeper shade where the light one faded the text, today's shade on dark segments", () => {
  const seg = (id: string, slot: number) => findPreset(id)!.bar.lines[2][slot];
  assertEquals(calmChip(seg("sunset", 1)), "#933f54", "Sunset 5h: was #da7a91, text 2.78:1");
  assertEquals(
    calmChip(seg("rainbow", 0)),
    mix(seg("rainbow", 0).bg, seg("rainbow", 0).fg, 0.2),
    "Rainbow CTX unchanged",
  );
});

Deno.test("bar saves the 7d for the prompt even when Claude Code sends no 5h window", () => {
  const usageFile = join(tempDir(), "usage");
  const reset = now() + 86400;
  bar({ ...fixture, rate_limits: { seven_day: { used_percentage: 6, resets_at: reset } } }, { usageFile });
  assertEquals(Deno.readTextFileSync(usageFile), `0 - ${reset} 6\n`);
});

Deno.test("an idle session redrawing old numbers doesn't overwrite newer ones in the shared file", () => {
  const dir = tempDir();
  const usageFile = join(dir, "usage");
  const snapshotFile = join(dir, "sessions", "old.json");
  const reset = now() + 86400;
  const at = (pct: number) => ({
    ...fixture,
    rate_limits: { seven_day: { used_percentage: pct, resets_at: reset } },
  });
  bar(at(96), { usageFile, snapshotFile });
  assertEquals(Deno.readTextFileSync(usageFile), `0 - ${reset} 96\n`, "first draw of a session saves");
  Deno.writeTextFileSync(usageFile, `0 - ${reset} 6\n`); // a newer session's numbers
  bar(at(96), { usageFile, snapshotFile });
  assertEquals(
    Deno.readTextFileSync(usageFile),
    `0 - ${reset} 6\n`,
    "same numbers again: a redraw, not news",
  );
  bar(at(97), { usageFile, snapshotFile });
  assertEquals(Deno.readTextFileSync(usageFile), `0 - ${reset} 97\n`, "numbers changed: a new answer, saved");
});

Deno.test("a shared usage file that couldn't be written is tried again on the next draw", () => {
  const dir = tempDir();
  const usageFile = join(dir, "usage");
  const snapshotFile = join(dir, "sessions", "s.json");
  const reset = now() + 86400;
  const p = { ...fixture, rate_limits: { seven_day: { used_percentage: 40, resets_at: reset } } };
  Deno.mkdirSync(usageFile); // the write fails: a folder sits where the file goes
  bar(p, { usageFile, snapshotFile });
  Deno.removeSync(usageFile);
  bar(p, { usageFile, snapshotFile });
  assertEquals(Deno.readTextFileSync(usageFile), `0 - ${reset} 40\n`);
});

Deno.test("line 3 shows the budget hub's points for this plan session", () => {
  const id = "de565990-eb23-424e-bed3-3cb528e6cfee";
  const costDir = tempDir();
  Deno.mkdirSync(join(costDir, "sessions"));
  Deno.writeTextFileSync(
    join(costDir, "scan.json"),
    JSON.stringify({ v: 1, last_scan_at: new Date().toISOString(), update_every_s: 60 }),
  );
  Deno.writeTextFileSync(
    join(costDir, "sessions", `${id}.json`),
    JSON.stringify({ v: 1, session_id: id, billing: "plan", points: 4.2, usd: 458.4 }),
  );
  const p = payload({ session_id: id, cost: { total_cost_usd: 737.88 } });
  assertStringIncludes(plain(p, { costDir }), "(≈4.2 pts)");
  assertStringIncludes(
    plain(payload({ cost: { total_cost_usd: 737.88 } }), { costDir }),
    "(Claude Code $737.88)",
  );
});
