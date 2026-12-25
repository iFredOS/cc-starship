// The Claude Code status bar: maps the session JSON to CC_* env vars and renders
// them with `starship prompt` using the generated statusline.toml. Segments and
// formats follow the cc-memento oh-my-posh bar, with Nerd Font icons.
import { usageLine } from "./usage.ts";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { bg, contrast, fg, mix } from "./color.ts";
import { costLabel } from "./cost.ts";
import { limitsChanged, saveSnapshot } from "./hook.ts";
import { home } from "./paths.ts";
import type { Preset } from "./presets.ts";
import { type Clock, DEFAULT_PREFS, formatWhen, type Language, resolvePrefs } from "./when.ts";

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;

export interface BarOptions {
  preset: Preset;
  configPath: string;
  starship: string;
  columns?: number;
  accountEmail?: string;
  usageFile?: string;
  /** A git status already worked out for this folder (previews of every look share one). */
  git?: GitStatus;
  /** Where to save this session's numbers for the usage hook. */
  snapshotFile?: string;
  /** Language and clock for reset times; defaults to the system's. */
  prefs?: { language: Language; clock: Clock };
  /** A newer cc-starship release, shown at the end of line 3. */
  update?: string | null;
  /** A budget hub's folder of official-price session costs (see cost.ts); none: Claude Code's figure. */
  costDir?: string;
  /** The auto-compact window set for this model, when there is one (see compactWindow). */
  compactWindow?: number | null;
}

const ESC = "\x1b";
// Placeholders resolved once a segment's slot (and so its colors) is known:
/** back to the segment's text color */
const RESTORE = "\x00";
/** the preset's accent color, or the segment's text color where the accent is hard to see */
const ACCENT = "\x02";
/** a warning chip, `\x05 level \x06 text \x07`: its colors depend on the segment it lands in */
// deno-lint-ignore no-control-regex -- placeholders
const CHIP_RE = /\x05([nwc])\x06(.*?)\x07/g;

// Nerd Font icons, as escapes: raw glyphs are invisible and get lost in edits.
const ICON = {
  folder: "\uf07b",
  version: "\uf02b",
  account: "\uf007",
  branch: "\ue725",
  worktree: "\u{f0645}",
  diff: "\uf440",
  clock: "\uf017",
  context: "\uf1c0",
  cacheWarm: "\uf06d",
  cacheCold: "\uf2dc",
  fiveHour: "\uf252",
  sevenDay: "\uf073",
  warning: "\uf071",
  update: "\uf0aa",
};

/** Claude Code's own symbol for each effort level (since 2.1.111); names are shown as it sends them. */
const EFFORT: Record<string, string> = { low: "○", medium: "◐", high: "●", xhigh: "◉", max: "◈" };

function cleanModelName(displayName?: string, id?: string): string {
  if (displayName?.trim()) return displayName.replace(/\s*\([^)]*\)/g, "").replace(/^claude\s+/i, "").trim();
  if (!id) return "Claude";
  const [family = "", ...ver] = id.replace(/\[1m\]$|-1m$/i, "").replace(/^claude-/i, "").replace(
    /-\d{6,}$/,
    "",
  )
    .split("-");
  const name = family ? family[0].toUpperCase() + family.slice(1) : "";
  return ver.length ? `${name} ${ver.join(".")}` : name;
}

function formatTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1e3);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`; // 13h03m: tight, but never ambiguous
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

// " 6PM", " Sat 18:00", " sam. 18h" (see formatWhen): after a chip its arrow already
// separates them; after "Extra" a " · " does.
function formatReset(
  epochSeconds: number | undefined,
  prefs: { language: Language; clock: Clock },
  separator = " ",
): string {
  return epochSeconds ? `${separator}${formatWhen(new Date(epochSeconds * 1000), new Date(), prefs)}` : "";
}

// Every percentage is a chip with powerline arrows at both ends (\u{e0b0}, like the bar's
// own): the segment flows into the chip and the chip back out. Below 70% a calm one, a shade
// of its segment; from 70% amber, from 90% red with ▲. Colors are chosen once the segment
// is known: see paintChip.
function percent(value?: number): string {
  const p = Math.round(value ?? 0);
  const level = p >= 90 ? "c" : p >= 70 ? "w" : "n";
  return `\x05${level}\x06${p >= 90 ? "▲" : ""}${p}%\x07`;
}

const WARNING = { warn: "#fabd2f", crit: "#fb4934" } as const;
const CHIP_DARK = "#1d2021";
/** Below this contrast a chip hardly shows against its segment. */
const MIN_CHIP_CONTRAST = 1.5;
/**
 * How far toward black the fallback chip takes its segment's color. Amber and red only come
 * that close to a bright segment, so the shade is dark: at 0.7, amber or red text on it reads
 * at 4.3:1 or more on every look (tested).
 */
const DEEP_SHADE = 0.7;

/**
 * The colors of a warning chip on a segment with background `segmentBg`: amber or red with
 * dark text, which reads on most looks; where that nearly matches the segment (Nord's yellow
 * 5h, Tidepool's amber 7d), a deep shade of the segment's own color with amber or red text,
 * so the chip still looks part of the bar.
 */
export function chipFor(level: keyof typeof WARNING, segmentBg: string): { bg: string; fg: string } {
  const bright = { bg: WARNING[level], fg: CHIP_DARK };
  return contrast(bright.bg, segmentBg) >= MIN_CHIP_CONTRAST
    ? bright
    : { bg: mix(segmentBg, "#000000", DEEP_SHADE), fg: WARNING[level] };
}

/** A light calm chip: this far from its segment's color toward the segment's text. */
const CALM_SHADE = 0.2;
/** A deep calm chip: this far from its segment's color away from the text (toward black or white). */
const CALM_DEEP = 0.3;
/** A deep calm chip must stay at least this far from a dark terminal background, or it reads as a hole. */
const CALM_MIN_FROM_TERMINAL = 1.75;

/**
 * The background of a chip below 70% (choice "C", 2026-11-13, by a blind panel of three model families):
 * shaded away from the text, which makes the number easier to read, where that keeps the chip clear of a dark
 * terminal (Sunset, Autumn, Tidepool, Jewel 5h; Nord's yellow 5h); elsewhere, on dark segments, the light shade.
 */
export function calmChip(seg: { bg: string; fg: string }): string {
  const lightText = contrast(seg.fg, "#000000") > contrast(seg.fg, "#ffffff");
  const deep = mix(seg.bg, lightText ? "#000000" : "#ffffff", CALM_DEEP);
  return contrast(deep, CHIP_DARK) >= CALM_MIN_FROM_TERMINAL ? deep : mix(seg.bg, seg.fg, CALM_SHADE);
}

/** A chip token (see CHIP_RE) as colored text, on a segment with these colors. */
function paintChip(level: string, text: string, seg: { bg: string; fg: string }): string {
  const calm = level === "n";
  const chip = calm ? { bg: calmChip(seg), fg: seg.fg } : chipFor(level === "c" ? "crit" : "warn", seg.bg);
  const label = calm ? ` ${text} ` : `${ESC}[1m ${text} ${ESC}[22m`;
  return `${bg(chip.bg)}${fg(seg.bg)}\u{e0b0}${fg(chip.fg)}${label}` +
    `${bg(seg.bg)}${fg(chip.bg)}\u{e0b0}${bg(seg.bg)}${fg(seg.fg)}`;
}

// Branch name and its " ↑1 ↓2 *" marks from `git status`; "─" outside a repository.
export type GitStatus = { name: string; marks: string };

export function gitStatus(dir: string): GitStatus {
  const git = (...args: string[]) => {
    const out = new Deno.Command("git", { args: ["-C", dir, ...args], stdout: "piped", stderr: "null" })
      .outputSync();
    if (!out.success) throw new Error("git failed");
    return new TextDecoder().decode(out.stdout);
  };
  try {
    const [head = "", ...changes] = git("status", "--branch", "--porcelain", "--untracked-files=no").split(
      "\n",
    );
    let name = head.replace(/^## (No commits yet on )?/, "").split(/\.\.\.| /)[0];
    if (name === "HEAD") name = git("rev-parse", "--short", "HEAD").trim();
    const ahead = head.match(/ahead (\d+)/);
    const behind = head.match(/behind (\d+)/);
    const marks = [ahead && `↑${ahead[1]}`, behind && `↓${behind[1]}`, changes.some((l) => l.trim()) && "*"];
    return { name, marks: marks.filter(Boolean).map((m) => ` ${m}`).join("") };
  } catch {
    return { name: "─", marks: "" };
  }
}

/**
 * How many other live worktrees this repo has, read from `.git/worktrees` (no git process:
 * on Windows each one costs ~40 ms). In a linked worktree the main checkout counts too;
 * worktrees whose folder is gone (git's "prunable") don't.
 */
function otherWorktrees(dir: string): number {
  for (let d = dir;; d = dirname(d)) {
    const entry = join(d, ".git");
    let info: Deno.FileInfo;
    try {
      info = Deno.statSync(entry);
    } catch {
      if (dirname(d) === d) return 0;
      continue;
    }
    let common = entry, own = "";
    if (!info.isDirectory) {
      const gitdir = /^gitdir:\s*(.+)$/m.exec(Deno.readTextFileSync(entry))?.[1].trim();
      if (!gitdir) return 0;
      const ownDir = resolve(d, gitdir); // <common>/worktrees/<name>
      own = basename(ownDir);
      common = dirname(dirname(ownDir));
    }
    const main = own && basename(common) === ".git" ? 1 : 0;
    const worktrees = join(common, "worktrees");
    try {
      const live = [...Deno.readDirSync(worktrees)].filter((wt) =>
        wt.name !== own && isLive(join(worktrees, wt.name))
      );
      return main + live.length;
    } catch {
      return main; // no linked worktrees
    }
  }
}

/** A linked worktree's folder still exists (git calls the others "prunable"). */
function isLive(folder: string): boolean {
  try {
    Deno.statSync(resolve(folder, Deno.readTextFileSync(join(folder, "gitdir")).trim()));
    return true;
  } catch {
    return false;
  }
}

const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// In a worktree, its name replaces the branch; the branch is added only when it
// isn't the one Claude Code derived from the name ("worktree-<name>").
function branchLabel(j: Json, git: { name: string; marks: string }, max: number): string | null {
  const worktree = j.worktree?.name || j.workspace?.git_worktree;
  const branch = `${ICON.branch} ${truncate(git.name, max)}`;
  if (!worktree) return git.name === "─" ? null : `${branch}${git.marks}`;
  const derived = git.name === "─" ||
    [worktree, `worktree-${worktree}`, j.worktree?.branch].includes(git.name);
  return `${ICON.worktree} ${truncate(worktree, max)}${derived ? "" : ` ${branch}`}${git.marks}`;
}

// The directory as Starship's directory module shows it, for width estimates.
function directoryLabel(dir: string): string {
  const h = home().replaceAll("\\", "/");
  const d = dir.replaceAll("\\", "/");
  const shown = d.toLowerCase() === h.toLowerCase() || d.toLowerCase().startsWith(`${h.toLowerCase()}/`)
    ? `~${d.slice(h.length)}`
    : d;
  const parts = shown.split("/").filter(Boolean);
  return `${ICON.folder} ${parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : shown}`;
}

const visibleLength = (s: string) =>
  // A chip adds a space and an arrow at each end.
  // deno-lint-ignore no-control-regex -- strips ANSI colors and the color placeholders
  [...s.replace(CHIP_RE, (_, __, text) => `    ${text}`).replace(/\x1b\[[0-9;]*m|[\x00-\x07]/g, "")].length;

// Start cap, then each segment with a space on both sides and its arrow or end cap.
const lineWidth = (segments: string[]) => 1 + segments.reduce((w, s) => w + visibleLength(s) + 3, 0);

type Segments = Record<string, string | null | false | undefined>;

// Applies `steps` (a shorter text, or null to drop) in order until the line fits.
function fit(segments: Segments, steps: Segments[], budget: number): string[] {
  let current = segments;
  const visible = (s: Segments) => Object.values(s).filter(Boolean) as string[];
  for (const step of steps) {
    if (lineWidth(visible(current)) <= budget) break;
    current = { ...current, ...step };
  }
  return visible(current);
}

// Saves 5h/7d usage for the shell prompt: "<5h reset> <5h %> <7d reset> <7d %>".
/** False when the file couldn't be written. */
function saveUsage(file: string, fiveHour?: Json, sevenDay?: Json): boolean {
  const line = usageLine(fiveHour, sevenDay);
  if (!line) return true;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${Deno.pid}`;
    writeFileSync(tmp, `${line}\n`);
    renameSync(tmp, file);
    return true;
  } catch {
    // The shell prompt keeps the previous numbers until the next draw tries again.
    return false;
  }
}

/**
 * The tokens at which "100%" is reached, or null while that isn't certain enough to show. Claude Code
 * (2.1.336 on) counts the percentage up to the auto-compact point but doesn't send that point. The
 * percentage is a whole number, so tokens and percentage only leave a range. The limit is `configured`
 * (see compactWindow) when that is in the range; else the one multiple of 50K, or the model's full
 * window, that is. Two that fit, or none: no guess.
 */
export function contextLimit(ctx: Json, configured?: number | null): number | null {
  const tokens = Number(ctx.total_input_tokens) || 0, pct = Number(ctx.used_percentage) || 0;
  const size = Number(ctx.context_window_size) || 0;
  if (tokens <= 0 || pct <= 0 || pct >= 100 || size <= 0) return null;
  const from = tokens * 100 / (pct + 0.5), to = Math.min(size, tokens * 100 / (pct - 0.5));
  const fits = (n: number) => n >= from && n <= to;
  if (configured && fits(Math.min(configured, size))) return Math.min(configured, size);
  const STEP = 50_000;
  const found = new Set(size >= from && size <= to ? [size] : []);
  for (let n = Math.ceil(from / STEP) * STEP; n <= to && found.size < 2; n += STEP) found.add(n);
  return found.size === 1 ? [...found][0] : null;
}

/**
 * The auto-compact window set for this model: the CLAUDE_CODE_AUTO_COMPACT_WINDOW variable, else what
 * /autocompact saved for the model, else the setting for every model. Null when it's "auto" or unset; a
 * project's setting or `--autocompact` isn't seen here, and contextLimit drops a value that doesn't fit.
 */
export function compactWindow(settings: Json | null, modelId?: string, env?: string): number | null {
  // Claude Code takes "200k" and "1M" there too, raises a smaller number to 100K, and ignores the rest.
  const [, digits, unit] = String(env ?? "").trim().match(/^(\d+(?:\.\d+)?)([km]?)$/i) ?? [];
  const fromEnv = Number(digits) * ({ k: 1e3, m: 1e6 }[unit?.toLowerCase()] ?? 1);
  if (fromEnv > 0) return Math.max(fromEnv, 100_000);
  const id = String(modelId ?? "").replace(/\[1m\]$/i, "");
  const saved = settings?.modelSettings?.[id]?.autoCompactWindow ?? settings?.autoCompactWindow;
  return Number(saved) > 0 ? Number(saved) : null;
}

/** The settings file at `file` for compactWindow; {} when it can't be read. */
export function readSettings(file: string): Json {
  try {
    return JSON.parse(Deno.readTextFileSync(file)) ?? {};
  } catch {
    return {};
  }
}

/** 400000 as "400K", 1000000 as "1M": a limit is a round number, unlike the tokens used. */
const formatLimit = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : `${Math.round(n / 1e3)}K`);

/**
 * The prompt cache, only when it matters (choice "A", the owner's, 2026-12-24): nothing while it's fresh, a
 * countdown near its end, then the tokens the next message re-reads. Claude Code redraws an idle session's
 * bar every minute with the last numbers it had, so the end is judged by the clock, not by `warm` alone.
 */
function cacheLabel(cache: Json | undefined, now = Date.now() / 1000): string {
  if (!cache?.caching_observed) return "";
  const left = (Number(cache.expires_at) || 0) - now;
  if (cache.warm && left > 0) {
    const near = cache.ttl === "5m" ? 60 : 600;
    return left <= near ? `${ICON.cacheWarm} cache ${Math.max(1, Math.floor(left / 60))}m` : "";
  }
  const tokens = Number(cache.recache_tokens_if_cold) || 0;
  return tokens > 0 ? `${ICON.cacheCold} cold: re-reads ${formatTokens(tokens)}` : "";
}

/** The CC_* env vars for one render, and the directory to run Starship in. */
export function buildBar(j: Json, opts: BarOptions): { dir: string; vars: Record<string, string> } {
  const dir = j.workspace?.current_dir || j.cwd || home();
  const ctx = j.context_window ?? {};
  const cost = j.cost ?? {};
  const limits = j.rate_limits ?? {};
  const effort = String(j.effort?.level ?? "");
  const fiveHour = limits.five_hour;
  const sevenDay = limits.seven_day;
  const git = opts.git ?? gitStatus(dir);
  const others = git.name === "─" ? 0 : otherWorktrees(dir);
  const branch = branchLabel(j, git, 24);
  const withOthers = branch && others > 0 ? `${branch} · ${ICON.worktree} ${others} more` : branch;
  // Claude Code sets COLUMNS; keep a margin for the bar's own indent.
  const budget = (opts.columns ?? Infinity) - 2;
  // An idle session redraws its last numbers: saving those would put back what a newer session replaced.
  const saved = !opts.usageFile || (opts.snapshotFile && !limitsChanged(opts.snapshotFile, j)) ||
    saveUsage(opts.usageFile, fiveHour, sevenDay);
  // A failed save leaves the snapshot's numbers as they were, so the next draw sees a change and tries again.
  if (opts.snapshotFile && saved) saveSnapshot(opts.snapshotFile, j);
  const prefs = opts.prefs ?? resolvePrefs(DEFAULT_PREFS);

  const accent = (s: string) => `${ACCENT}${s}${RESTORE}`;
  const diff = `${ICON.diff} +${cost.total_lines_added ?? 0}/−${cost.total_lines_removed ?? 0}`;
  const fiveHourUsage = fiveHour?.used_percentage != null &&
    `${ICON.fiveHour} 5h ${
      fiveHour.used_percentage >= 100 ? `${ICON.warning} Extra` : percent(fiveHour.used_percentage)
    }`;
  const sevenDayUsage = sevenDay?.used_percentage != null &&
    `${ICON.sevenDay} 7d ${percent(sevenDay.used_percentage)}`;

  // Each line lists its segments, then what to shorten or drop first when narrow.
  const line1 = fit(
    {
      model: `${accent("✻")} ${cleanModelName(j.model?.display_name, j.model?.id)}`,
      effort: EFFORT[effort] ? `${accent(EFFORT[effort])} ${effort}` : effort,
      version: j.version && `${ICON.version} v${j.version}`,
      account: opts.accountEmail && `${ICON.account} ${opts.accountEmail}`,
    },
    [{ account: null }, { version: null }, { effort: null }],
    budget,
  );

  const line2 = fit(
    {
      directory: directoryLabel(dir),
      branch: withOthers,
      diff: cost.total_duration_ms > 0
        ? `${diff} · ${ICON.clock} ${formatDuration(cost.total_duration_ms)}`
        : diff,
    },
    [{ branch }, { diff }, { branch: branchLabel(j, git, 12) }, { diff: null }],
    budget,
  ).slice(1);

  const limit = contextLimit(ctx, opts.compactWindow);
  const contextUsed = `${ICON.context} CTX ${percent(ctx.used_percentage)}`;
  const tokensAndCost = `${formatTokens(ctx.total_input_tokens ?? 0)} (${
    costLabel(Number(cost.total_cost_usd) || 0, j.session_id, opts.costDir, Date.now())
  })`;
  const contextShort = `${contextUsed} / ${tokensAndCost}`;
  const cache = cacheLabel(j.prompt_cache);
  const withCache = (s: string) => (cache ? `${s} · ${cache}` : s);
  const line3 = fit({
    context: withCache(limit ? `${contextUsed} of ${formatLimit(limit)} · ${tokensAndCost}` : contextShort),
    fiveHour: fiveHourUsage &&
      fiveHourUsage + formatReset(fiveHour.resets_at, prefs, fiveHour.used_percentage >= 100 ? " · " : " "),
    sevenDay: sevenDayUsage && sevenDayUsage + formatReset(sevenDay.resets_at, prefs),
    update: opts.update && `${accent(ICON.update)} cc-starship ${opts.update}`,
  }, [
    { update: null },
    { context: withCache(contextShort) },
    { context: contextShort },
    { sevenDay: sevenDayUsage },
    { fiveHour: fiveHourUsage },
    {
      sevenDay: null,
    },
    {
      fiveHour: null,
    },
  ], budget);

  const vars: Record<string, string> = {};
  // Line 2's first slot is Starship's own directory module.
  const lines: [number, string[], number][] = [[1, line1, 0], [2, line2, 1], [3, line3, 0]];
  for (const [l, segments, offset] of lines) {
    segments.forEach((s, i) => {
      const slot = i + offset;
      const colors = opts.preset.bar.lines[l - 1][slot];
      const accent = contrast(opts.preset.bar.accent, colors.bg) >= 3 ? opts.preset.bar.accent : colors.fg;
      vars[`CC_L${l}_${slot + 1}`] = s
        .replace(CHIP_RE, (_, level, text) => paintChip(level, text, colors))
        .replaceAll(ACCENT, fg(accent))
        .replaceAll(RESTORE, fg(colors.fg));
    });
    vars[`CC_L${l}_END${segments.length + offset}`] = "1";
  }
  return { dir, vars };
}

/** The `starship prompt` run that draws the bar, and what to show if Starship can't run. */
export function barCommand(j: Json, opts: BarOptions): { command: Deno.Command; fallback: string } {
  const { dir, vars } = buildBar(j, opts);
  let cwd = dir;
  try {
    Deno.statSync(cwd);
  } catch {
    cwd = home();
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(Deno.env.toObject())) if (!k.startsWith("CC_")) env[k] = v;
  Object.assign(env, vars, { PWD: cwd, STARSHIP_SHELL: "", STARSHIP_CONFIG: opts.configPath });
  const command = new Deno.Command(opts.starship, {
    args: ["prompt"],
    cwd,
    env,
    clearEnv: true,
    stdout: "piped",
    stderr: "null",
  });
  return { command, fallback: `✻ ${cleanModelName(j.model?.display_name, j.model?.id)}` };
}

/** What a finished Starship run printed, or `fallback` when it failed. */
export const barOutput = (out: Deno.CommandOutput | null, fallback: string) =>
  out?.success ? new TextDecoder().decode(out.stdout) : fallback;

/** Renders the bar; falls back to the model name if Starship can't run. */
export function renderBar(j: Json, opts: BarOptions): string {
  const { command, fallback } = barCommand(j, opts);
  try {
    return barOutput(command.outputSync(), fallback);
  } catch {
    return fallback;
  }
}

export function readAccountEmail(file: string): string {
  try {
    const email = JSON.parse(Deno.readTextFileSync(file))?.oauthAccount?.emailAddress;
    return typeof email === "string" ? email : "";
  } catch {
    return "";
  }
}

export { join };
