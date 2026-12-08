// Install, theme switch and uninstall. Install records the prior state of every
// file it touches in manifest.json (never overwritten by a later install), so
// uninstall can put each one back byte for byte.
import { replaceBinary } from "./selfupdate.ts";
import { createHash } from "node:crypto";
import { basename, dirname, extname, join, resolve } from "node:path";
import { installDir, isWindows, legacyInstallDir, paths, readState, type State } from "./paths.ts";
import { memoryBlock, promptOffBlock, psQuote, zshQuote } from "./memory.ts";
import {
  applyWindowsTerminal,
  GHOSTTY_LINES,
  restoreWindowsTerminal,
  TERMINAL_FONT,
  TERMINAL_SIZE,
  terminalFiles,
  type WindowsTerminalPrior,
} from "./terminal.ts";
import { barConfig, findPreset, type Preset, shellConfig } from "./presets.ts";
import { DEFAULT_PREFS, type Prefs } from "./when.ts";
import { installedByUs, uninstallFont } from "./fonts.ts";

const MARK_START = "# >>> cc-starship >>>";
const MARK_END = "# <<< cc-starship <<<";
const MEMORY_START = "# >>> cc-starship memory >>>";
const MEMORY_END = "# <<< cc-starship memory <<<";
const PROMPT_OFF_START = "# >>> cc-starship prompt off >>>";
const PROMPT_OFF_END = "# <<< cc-starship prompt off <<<";
const PATH_START = "# >>> cc-starship path >>>";
const PATH_END = "# <<< cc-starship path <<<";
const TERMINAL_START = "# >>> cc-starship terminal >>>";
const TERMINAL_END = "# <<< cc-starship terminal <<<";

type Prior = { kind: "missing" } | { kind: "file"; backup: string } | { kind: "symlink"; target: string };

interface FileEntry {
  path: string;
  prior: Prior;
  /** sha256 of what we last wrote. */
  written: string;
}

interface SettingsEntry extends FileEntry {
  hadStatusLine: boolean;
  priorStatusLine: unknown;
}

interface ProfileEntry {
  path: string;
  created: boolean;
  /** The exact text appended, removed again on uninstall. */
  block: string;
}

interface Manifest {
  version: 1;
  installedAt: string;
  starshipConfig?: FileEntry;
  settings?: SettingsEntry;
  profiles: ProfileEntry[];
  /** Blocks putting the installed binary's folder on PATH, one per profile. */
  path?: ProfileEntry[];
  /** Shell memory blocks, one per profile. */
  memory?: ProfileEntry[];
  /** With the shell prompt off: blocks restoring the shell's own prompt where the profile starts Starship. */
  promptOff?: ProfileEntry[];
  /** cmux/Ghostty config blocks. */
  terminal?: ProfileEntry[];
  /** Windows PowerShell's CurrentUser execution policy before we allowed scripts; null: not changed. */
  executionPolicy?: { prior: string | null };
  /** `font`: the default font we last wrote (missing in older manifests, which wrote size 15). */
  windowsTerminal?: FileEntry & { fonts: WindowsTerminalPrior; font?: { face: string; size: number } };
}

export interface InstallOptions {
  /** The starship executable to use ("starship" when it's on PATH). */
  starship: string;
  /** Where the installed binary lives; Claude Code and the shell prompt run it. */
  bin: string;
  /** Copy the running binary to `bin` (compiled builds only). */
  copySelf?: boolean;
}

// UTF-8 with any BOM kept as U+FEFF, so files are written back exactly.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const readText = (path: string) => decoder.decode(Deno.readFileSync(path));
const writeText = (path: string, text: string) => {
  Deno.mkdirSync(dirname(path), { recursive: true });
  Deno.writeFileSync(path, new TextEncoder().encode(text));
};
const sha = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");

function lstat(path: string): Deno.FileInfo | null {
  try {
    return Deno.lstatSync(path);
  } catch {
    return null;
  }
}

function readManifest(): Manifest | null {
  try {
    return JSON.parse(Deno.readTextFileSync(paths.manifest()));
  } catch {
    return null;
  }
}

const saveManifest = (m: Manifest) => writeText(paths.manifest(), JSON.stringify(m, null, 2) + "\n");

/** Records what is at `path` now, backing up a regular file. */
function recordPrior(path: string, label: string): Prior {
  const info = lstat(path);
  if (!info) return { kind: "missing" };
  if (info.isSymlink) return { kind: "symlink", target: Deno.readLinkSync(path) };
  const backup = join(paths.backups(), label);
  Deno.mkdirSync(paths.backups(), { recursive: true });
  Deno.copyFileSync(path, backup);
  return { kind: "file", backup };
}

/** Writes a whole file we own; a symlink is replaced, never written through. */
function writeOwned(path: string, text: string): string {
  if (lstat(path)?.isSymlink) Deno.removeSync(path);
  writeText(path, text);
  return sha(text);
}

function restorePrior(path: string, prior: Prior): void {
  if (lstat(path)) Deno.removeSync(path);
  if (prior.kind === "file") {
    Deno.mkdirSync(dirname(path), { recursive: true });
    Deno.copyFileSync(prior.backup, path);
  } else if (prior.kind === "symlink") {
    Deno.symlinkSync(prior.target, path);
  }
}

function currentSha(path: string): string | null {
  try {
    return sha(Deno.readFileSync(path));
  } catch {
    return null;
  }
}

// ── Claude Code settings ─────────────────────────────────────────────────

/** The binary as a command word: forward slashes work in every Windows shell, and quotes
 * only when needed (PowerShell, which Claude Code may use for hooks, can't run a quoted path). */
function commandPath(bin: string): string {
  const path = bin.replaceAll("\\", "/");
  return /^[\w/:.-]+$/.test(path) ? path : JSON.stringify(path);
}

const statusLineCommand = (bin: string) => `${commandPath(bin)} statusline`;

/** Our status line: `<cc-starship> statusline`, quoted or not (or under the old name). */
const isOurStatusLine = (line: unknown, bin: string) => {
  const command = (line as { command?: unknown } | undefined)?.command;
  return typeof command === "string" &&
    (command === statusLineCommand(bin) ||
      /(cc-starship|starship-statusline)[^"]*"? statusline$/.test(command));
};

function readSettings(path: string): Record<string, unknown> | null {
  if (!lstat(path)) return null;
  const text = readText(path);
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(
      `${path} has comments or trailing commas. Claude Code accepts them, but this installer can't ` +
        `safely rewrite that file. Remove them and run the installer again.`,
    );
  }
}

// ── Shell profiles ───────────────────────────────────────────────────────

/**
 * The shell profiles to set up. Finding PowerShell's means starting each PowerShell (about
 * 0.3 s apiece), so an install saves the list in its state and later switches reuse it.
 */
export function shellProfiles(state?: { profilePaths?: string[] }): string[] {
  const override = Deno.env.get("CC_STARSHIP_PROFILES");
  if (override !== undefined) return override.split(";").filter(Boolean);
  if (state?.profilePaths?.length) return state.profilePaths;
  if (!isWindows) return unixProfiles();
  // Ask each installed PowerShell for its own profile path (Documents may be redirected).
  return POWERSHELLS.map((exe) => {
    try {
      return profileFrom(new Deno.Command(exe, PROFILE_QUERY).outputSync());
    } catch {
      return null; // that PowerShell isn't installed
    }
  }).filter((p): p is string => !!p);
}

const POWERSHELLS = ["powershell", "pwsh"];
const PROFILE_QUERY: Deno.CommandOptions = {
  args: ["-NoProfile", "-Command", "$PROFILE"],
  stdout: "piped",
  stderr: "null",
};
const profileFrom = (out: Deno.CommandOutput) =>
  out.success ? new TextDecoder().decode(out.stdout).trim() || null : null;

function unixProfiles(): string[] {
  const profiles = [join(Deno.env.get("HOME")!, ".zshrc")];
  if ((Deno.env.get("SHELL") ?? "").endsWith("bash")) profiles.push(join(Deno.env.get("HOME")!, ".bashrc"));
  return profiles;
}

/**
 * Looks the profiles up again without blocking (the panel does this as it opens), so a
 * PowerShell installed since install is found by the next switch.
 */
export async function refreshProfilePaths(): Promise<void> {
  if (Deno.env.get("CC_STARSHIP_PROFILES") !== undefined) return;
  const found = isWindows
    ? (await Promise.all(
      POWERSHELLS.map((exe) => new Deno.Command(exe, PROFILE_QUERY).output().then(profileFrom, () => null)),
    )).filter((p): p is string => !!p)
    : unixProfiles();
  // Read the state only now: a switch made meanwhile is kept.
  const state = readState() as InstalledState | null;
  if (!state || !found.length || canonical(found) === canonical(state.profilePaths ?? [])) return;
  writeText(paths.state(), JSON.stringify({ ...state, profilePaths: found }, null, 2) + "\n");
}

function initLine(profile: string, starship: string): string {
  if (extname(profile).toLowerCase() === ".ps1") {
    return `Invoke-Expression (& ${psQuote(starship)} init powershell | Out-String)`;
  }
  const shell = basename(profile).includes("bash") ? "bash" : "zsh";
  const exe = starship === "starship" ? "starship" : zshQuote(starship);
  return `eval "$(${exe} init ${shell})"`;
}

/** Appends `lines` between markers, in the profile's own line endings. */
function appendBlock(
  profile: string,
  lines: string[],
  start: string,
  end: string,
  ours: boolean,
): ProfileEntry {
  const exists = lstat(profile) !== null;
  const text = exists ? readText(profile) : "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lead = text && !text.endsWith("\n") ? eol : "";
  const block = lead + [start, ...lines, end].join(eol) + eol;
  writeText(profile, text + block);
  // A profile the installer created is deleted again once all its blocks are gone.
  return { path: profile, created: !exists || ours, block };
}

function hookProfile(profile: string, starship: string, ours: boolean): ProfileEntry | null {
  const text = lstat(profile) ? readText(profile) : "";
  if (startsStarship(text)) return null; // already starts Starship
  return appendBlock(profile, [initLine(profile, starship)], MARK_START, MARK_END, ours);
}

/** Profiles the installer created, by any component. */
const createdByUs = (m: Manifest, path: string) =>
  [...m.profiles, ...(m.path ?? []), ...(m.memory ?? [])].some((e) => e.path === path && e.created);

/** Removes `entry`'s block; `all` are the other blocks, which may need the line break it carried. */
function unhookProfile(entry: ProfileEntry, all: ProfileEntry[]): string {
  if (!lstat(entry.path)) return `${entry.path}: already gone`;
  const text = readText(entry.path);
  const at = text.lastIndexOf(entry.block);
  if (at < 0) return `${entry.path}: the cc-starship block was edited; remove it yourself`;
  const after = text.slice(at + entry.block.length);
  // A block appended to a profile without a final newline starts with one. If text follows,
  // that newline stays (or the lines would join), and the block after it now owns it.
  const lead = /^\r?\n/.exec(entry.block)?.[0] ?? "";
  const keep = lead && after ? lead : "";
  const next = keep && all.find((e) => e !== entry && e.path === entry.path && after.startsWith(e.block));
  if (next) next.block = keep + next.block;
  const rest = text.slice(0, at) + keep + after;
  if (entry.created && rest.replace(/^\uFEFF/, "").trim() === "") {
    Deno.removeSync(entry.path);
    return `${entry.path}: removed (the installer created it)`;
  }
  writeText(entry.path, rest);
  return `${entry.path}: removed the cc-starship block`;
}

const allBlocks = (m: Manifest) => [
  ...m.profiles,
  ...(m.path ?? []),
  ...(m.memory ?? []),
  ...(m.promptOff ?? []),
  ...(m.terminal ?? []),
];
const STARTS_STARSHIP = /starship(\.exe)?['"]?\s+init/;
/** A line, not commented out, that starts Starship. */
const startsStarship = (text: string) =>
  text.split(/\r?\n/).some((l) => !/^\s*#/.test(l) && STARTS_STARSHIP.test(l));

// ── Components ───────────────────────────────────────────────────────────

/** What can be switched on and off. `usage` needs `shell`; `usage` and `hook` need `bar` for data. */
export interface Components {
  bar: boolean;
  shell: boolean;
  usage: boolean;
  /** Claude Code gets the bar's usage numbers with every prompt. */
  hook: boolean;
  /** New tabs open in the last folder; history keeps one copy of each command. */
  memory: boolean;
  /** cmux, Ghostty and Windows Terminal use the same font, size and keys. */
  terminal: boolean;
}

export const ALL_COMPONENTS: Components = {
  bar: true,
  shell: true,
  usage: true,
  hook: true,
  memory: true,
  terminal: true,
};
/** Parts added after the first release start off for existing installs. */
const NEW_COMPONENTS_OFF = { hook: false, memory: false, terminal: false };

export interface InstalledState extends State {
  bin: string;
  components: Components;
  /** Language and clock for dates in the status bar. */
  prefs: Prefs;
  /** Shell profiles found at install (see shellProfiles). */
  profilePaths?: string[];
}

/** The installed state, or null when not installed. */
export function readInstalled(): InstalledState | null {
  const s = readState() as InstalledState | null;
  return s
    ? {
      ...s,
      components: s.components ? { ...NEW_COMPONENTS_OFF, ...s.components } : ALL_COMPONENTS,
      prefs: s.prefs ?? DEFAULT_PREFS,
    }
    : null;
}

function preset(id: string): Preset {
  const p = findPreset(id);
  if (!p) throw new Error(`unknown preset "${id}"`);
  return p;
}

function addShell(p: Preset, state: InstalledState, manifest: Manifest, report: string[]): void {
  const path = paths.starshipConfig();
  manifest.starshipConfig ??= { path, prior: recordPrior(path, "starship.toml"), written: "" };
  const entry = manifest.starshipConfig;
  const now = currentSha(entry.path);
  if (now !== null && entry.written && now !== entry.written) {
    // Edited by hand since we wrote it: keep a copy before replacing it.
    Deno.copyFileSync(entry.path, join(paths.backups(), `starship.toml.edited-${Date.now()}`));
  }
  entry.written = writeOwned(entry.path, shellConfig(p, state.bin, { usage: state.components.usage }));
  report.push(`${entry.path}: ${p.name} shell prompt`);
  for (const profile of shellProfiles(state)) {
    if (manifest.profiles.some((e) => e.path === profile)) continue;
    const hooked = hookProfile(profile, state.starship, createdByUs(manifest, profile));
    if (hooked) {
      manifest.profiles.push(hooked);
      report.push(`${profile}: added Starship start-up`);
    } else {
      report.push(`${profile}: already starts Starship, left as is`);
    }
  }
}

function removeShell(manifest: Manifest, report: string[]): void {
  const entry = manifest.starshipConfig;
  if (entry) {
    if (currentSha(entry.path) !== null && currentSha(entry.path) !== entry.written) {
      const kept = `${entry.path}.edited-${Date.now()}`;
      Deno.copyFileSync(entry.path, kept);
      report.push(`${entry.path}: you had edited it; your version is saved as ${kept}`);
    }
    restorePrior(entry.path, entry.prior);
    report.push(`${entry.path}: restored`);
    delete manifest.starshipConfig;
  }
  for (const profile of manifest.profiles) report.push(unhookProfile(profile, allBlocks(manifest)));
  manifest.profiles = [];
}

function shellKind(profile: string): "zsh" | "powershell" | null {
  if (extname(profile).toLowerCase() === ".ps1") return "powershell";
  return basename(profile).includes("zsh") ? "zsh" : null;
}

/**
 * Shell prompt off: profiles that still start Starship on their own get the shell's prompt back.
 * So do PowerShell profiles with shell memory, whose prompt is what saves the last folder.
 */
function syncPromptOff(state: InstalledState, manifest: Manifest, report: string[]): void {
  const needs = (profile: string) => {
    const kind = shellKind(profile);
    if (!kind || !lstat(profile)) return null;
    const text = readText(profile);
    return startsStarship(text) || (kind === "powershell" && state.components.memory) ? kind : null;
  };
  const profiles = shellProfiles(state);
  manifest.promptOff = (manifest.promptOff ?? []).filter((entry) => {
    if (profiles.includes(entry.path) && needs(entry.path)) return true;
    report.push(unhookProfile(entry, allBlocks(manifest)));
    return false;
  });
  for (const profile of profiles) {
    const kind = needs(profile);
    if (!kind || manifest.promptOff.some((e) => e.path === profile)) continue;
    const lines = promptOffBlock(kind).trimEnd().split("\n");
    manifest.promptOff.push(appendBlock(profile, lines, PROMPT_OFF_START, PROMPT_OFF_END, false));
    report.push(`${profile}: ${kind === "zsh" ? "zsh" : "PowerShell"}'s own prompt in new tabs`);
  }
}

function removePromptOff(manifest: Manifest, report: string[]): void {
  for (const entry of manifest.promptOff ?? []) report.push(unhookProfile(entry, allBlocks(manifest)));
  delete manifest.promptOff;
}

/**
 * Makes `list` hold one block in `file` with exactly `lines`. A block an older version wrote
 * is replaced where it is, so lines you added after it still come later. One you edited is
 * left alone. Returns what happened.
 */
function ensureBlock(
  manifest: Manifest,
  list: ProfileEntry[],
  file: string,
  lines: string[],
  [start, end]: [string, string],
): "same" | "written" | "edited" {
  const at = list.findIndex((e) => e.path === file);
  const wanted = [start, ...lines, end].join("\n") + "\n";
  const old = list[at];
  if (old && old.block.replace(/^\r?\n/, "").replaceAll("\r\n", "\n") === wanted) return "same";
  if (old && lstat(file)) {
    const text = readText(file);
    const pos = text.lastIndexOf(old.block);
    if (pos < 0) return "edited";
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const block = (/^\r?\n/.exec(old.block)?.[0] ?? "") + wanted.replaceAll("\n", eol);
    writeText(file, text.slice(0, pos) + block + text.slice(pos + old.block.length));
    old.block = block;
    return "written";
  }
  const ours = createdByUs(manifest, file) || (old?.created ?? false);
  if (old) list.splice(at, 1);
  list.push(appendBlock(file, lines, start, end, ours));
  return "written";
}

/** The report line for `ensureBlock`'s result, or none when nothing changed. */
function blockReport(result: ReturnType<typeof ensureBlock>, file: string, what: string): string[] {
  if (result === "same") return [];
  if (result === "edited") return [`${file}: you edited the cc-starship block, so it was left as is`];
  return [`${file}: ${what}`];
}

/**
 * The line adding `dir` to PATH, unless it is there already. At the end: Starship may be downloaded into the same
 * folder, and must not hide one installed later.
 */
function pathLine(profile: string, dir: string): string {
  if (extname(profile).toLowerCase() === ".ps1") {
    const d = psQuote(dir);
    return `if (($env:PATH -split ';') -notcontains ${d}) { $env:PATH = (@("$env:PATH".TrimEnd(';'), ${d}) | Where-Object { $_ }) -join ';' }`;
  }
  // \${PATH:+…}: an empty PATH gets no empty entry, which would mean the current folder.
  const d = zshQuote(dir);
  return `case ":$PATH:" in *:${d}:*) ;; *) export PATH="\${PATH:+$PATH:}"${d} ;; esac`;
}

/**
 * Every profile gets the cc-starship command, whatever is switched on: it is how the tool is used. Not for a run
 * from source, whose bin is deno itself.
 */
function addPath(state: InstalledState, manifest: Manifest, report: string[]): void {
  manifest.path ??= [];
  if (!basename(state.bin).toLowerCase().startsWith("cc-starship")) return;
  const dir = dirname(state.bin);
  for (const profile of shellProfiles(state)) {
    const result = ensureBlock(manifest, manifest.path, profile, [pathLine(profile, dir)], [
      PATH_START,
      PATH_END,
    ]);
    report.push(...blockReport(result, profile, `the cc-starship command works in new tabs (${dir})`));
  }
}

function removePath(manifest: Manifest, report: string[]): void {
  for (const entry of manifest.path ?? []) report.push(unhookProfile(entry, allBlocks(manifest)));
  delete manifest.path;
}

function addMemory(state: InstalledState, manifest: Manifest, report: string[]): void {
  manifest.memory ??= [];
  for (const profile of shellProfiles(state)) {
    const kind = shellKind(profile);
    if (!kind) {
      if (!manifest.memory.some((e) => e.path === profile)) {
        report.push(`${profile}: shell memory supports zsh and PowerShell only`);
      }
      continue;
    }
    const lines = memoryBlock(kind, paths.lastdir()).trimEnd().split("\n");
    report.push(
      ...blockReport(
        ensureBlock(manifest, manifest.memory, profile, lines, [MEMORY_START, MEMORY_END]),
        profile,
        "new tabs open in your last folder; history without duplicates",
      ),
    );
  }
}

function removeMemory(manifest: Manifest, report: string[]): void {
  const powershell = (manifest.memory ?? []).some((e) => shellKind(e.path) === "powershell");
  for (const entry of manifest.memory ?? []) report.push(unhookProfile(entry, allBlocks(manifest)));
  delete manifest.memory;
  // PowerShell's history was cleaned of duplicates; the copy from before stays yours.
  const appData = Deno.env.get("APPDATA");
  if (!powershell || !appData) return;
  const kept = join(
    appData,
    "Microsoft",
    "Windows",
    "PowerShell",
    "PSReadLine",
    "ConsoleHost_history.txt.before-cc-starship",
  );
  if (lstat(kept)) {
    report.push(`your PowerShell history from before is kept in ${kept}; delete it if you don't need it`);
  }
}

function parseJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readText(path).replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function addTerminal(manifest: Manifest, report: string[]): void {
  manifest.terminal ??= [];
  for (const file of terminalFiles()) {
    if (file.endsWith(".json")) {
      const wt = manifest.windowsTerminal;
      if (wt) {
        // Already set up: bring the default font up to date (an older version used size 15),
        // but only while it is still the one we wrote; a font you picked since stays.
        const data = parseJson(file) as
          | { profiles?: { defaults?: { font?: Record<string, unknown> } } }
          | null;
        const font = data?.profiles?.defaults?.font;
        const ours = wt.font ?? { face: TERMINAL_FONT, size: 15 };
        if (
          data && font && font.face === ours.face && font.size === ours.size &&
          (font.face !== TERMINAL_FONT || font.size !== TERMINAL_SIZE)
        ) {
          Object.assign(font, { face: TERMINAL_FONT, size: TERMINAL_SIZE });
          wt.written = writeOwned(file, JSON.stringify(data, null, 4) + "\n");
          report.push(`${file}: ${TERMINAL_FONT} ${TERMINAL_SIZE} for every profile`);
        }
        wt.font = data && font && font.face === TERMINAL_FONT && font.size === TERMINAL_SIZE
          ? { face: TERMINAL_FONT, size: TERMINAL_SIZE }
          : ours;
        continue;
      }
      const data = parseJson(file);
      if (!data) {
        report.push(`${file}: has comments, so set the font by hand (${TERMINAL_FONT} ${TERMINAL_SIZE})`);
        continue;
      }
      const prior = recordPrior(file, "windows-terminal-settings.json");
      const fonts = applyWindowsTerminal(data);
      const written = writeOwned(file, JSON.stringify(data, null, 4) + "\n");
      const font = { face: TERMINAL_FONT, size: TERMINAL_SIZE };
      manifest.windowsTerminal = { path: file, prior, written, fonts, font };
      report.push(`${file}: ${TERMINAL_FONT} ${TERMINAL_SIZE} for every profile`);
    } else {
      report.push(
        ...blockReport(
          ensureBlock(manifest, manifest.terminal, file, GHOSTTY_LINES, [TERMINAL_START, TERMINAL_END]),
          file,
          `${TERMINAL_FONT} ${TERMINAL_SIZE}, Option key as Alt`,
        ),
      );
    }
  }
}

/** JSON with keys in a fixed order, to compare content regardless of layout. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const backupOf = (e: FileEntry) => (e.prior.kind === "file" ? e.prior.backup : "none");

/**
 * Writes `data` back to `entry.path`; when it is exactly what was there before install,
 * the original file comes back byte for byte (or is removed, if there was none).
 */
function putBackJson(entry: FileEntry, data: Record<string, unknown>, indent: number): string {
  const before = entry.prior.kind === "file"
    ? parseJson(entry.prior.backup)
    : entry.prior.kind === "missing"
    ? {}
    : parseJson(resolve(dirname(entry.path), entry.prior.target));
  if (before && canonical(before) === canonical(data)) {
    restorePrior(entry.path, entry.prior);
    return "restored";
  }
  const text = JSON.stringify(data, null, indent) + "\n";
  if (entry.prior.kind === "symlink") {
    // Your link comes back; what changed since install is saved beside it, not written into the dotfile.
    const saved = `${entry.path}.cc-starship-edits.json`;
    writeText(saved, text);
    restorePrior(entry.path, entry.prior);
    return `your link is back; changes made since install are in ${saved}`;
  }
  writeText(entry.path, text);
  return "our changes taken out, yours kept";
}

function removeTerminal(manifest: Manifest, report: string[]): void {
  for (const entry of manifest.terminal ?? []) report.push(unhookProfile(entry, allBlocks(manifest)));
  delete manifest.terminal;
  const wt = manifest.windowsTerminal;
  if (wt) {
    const data = lstat(wt.path) ? parseJson(wt.path) : {};
    if (!data) {
      report.push(
        `${wt.path}: can't be read as JSON any more, so it was left as is (backup: ${backupOf(wt)})`,
      );
    } else {
      restoreWindowsTerminal(data, wt.fonts);
      report.push(`${wt.path}: ${putBackJson(wt, data, 4)}`);
    }
    delete manifest.windowsTerminal;
  }
}

const hookCommand = (bin: string) => `${commandPath(bin)} hook`;

type HookGroup = { matcher?: string; hooks?: { command?: string }[] };

/** Our hook: `<cc-starship> hook`, quoted or not (or under the old starship-statusline name). */
const isOurHook = (h: { command?: string }, bin: string) =>
  h.command === hookCommand(bin) || /(cc-starship|starship-statusline)[^"]*"? hook$/.test(h.command ?? "");

/** `data` with our usage hook added (or taken out), leaving every other hook alone. */
function setUsageHook(data: Record<string, unknown>, bin: string, on: boolean): void {
  const hooks = (data.hooks ?? {}) as Record<string, HookGroup[]>;
  // Take out only our hook; a group keeps any hooks of yours that share it.
  const groups: HookGroup[] = [];
  for (const g of hooks.UserPromptSubmit ?? []) {
    const kept = (g.hooks ?? []).filter((h) => !isOurHook(h, bin));
    if (kept.length === (g.hooks ?? []).length) groups.push(g);
    else if (kept.length) groups.push({ ...g, hooks: kept });
  }
  if (on) groups.push({ hooks: [{ type: "command", command: hookCommand(bin) } as { command: string }] });
  if (groups.length) hooks.UserPromptSubmit = groups;
  else delete hooks.UserPromptSubmit;
  if (Object.keys(hooks).length) data.hooks = hooks;
  else delete data.hooks;
}

/** settings.json holds two parts: the statusLine (bar) and the UserPromptSubmit hook. */
function syncSettings(state: InstalledState, manifest: Manifest, report: string[]): void {
  const { bar, hook } = state.components;
  if (!bar && !hook && !manifest.settings) return; // nothing of ours in settings.json
  const path = paths.claudeSettings();
  const settings = readSettings(path);
  manifest.settings ??= {
    path,
    prior: recordPrior(path, "settings.json"),
    written: "",
    hadStatusLine: settings !== null && "statusLine" in settings,
    priorStatusLine: settings?.statusLine ?? null,
  };
  const data = settings ?? {};
  if (bar) {
    data.statusLine = {
      type: "command",
      command: statusLineCommand(state.bin),
      padding: 0,
      refreshInterval: 60,
    };
  } else if (
    isOurStatusLine(data.statusLine, state.bin) ||
    canonical(data.statusLine) === canonical(manifest.settings.priorStatusLine)
  ) {
    // Off means no status bar, not the one set before install (uninstall puts that back).
    // One you set yourself since then stays.
    delete data.statusLine;
  }
  setUsageHook(data, state.bin, hook);
  if (!bar && !hook && !manifest.settings.hadStatusLine) {
    // Nothing of ours left and nothing to put back later: the file as it was.
    report.push(`${path}: ${putBackJson(manifest.settings, data, 2)}`);
    delete manifest.settings;
    return;
  }
  if (!bar) report.push(`${path}: no status bar in Claude Code`);
  manifest.settings.written = writeOwned(path, JSON.stringify(data, null, 2) + "\n");
  if (bar) report.push(`${path}: statusLine runs ${state.bin}`);
  if (hook) report.push(`${path}: Claude gets your usage (see "Send usage to Claude" for when)`);
}

function removeSettings(manifest: Manifest, report: string[], bin = ""): void {
  const entry = manifest.settings;
  if (!entry) return;
  // Put back only what we set; anything else changed since install (by you, or merged
  // into our later writes) stays.
  const data = readSettings(entry.path) ?? {};
  // A status line you set yourself since install stays; ours (or none) gives way to yours from before.
  if (!("statusLine" in data) || isOurStatusLine(data.statusLine, bin)) {
    if (entry.hadStatusLine) data.statusLine = entry.priorStatusLine;
    else delete data.statusLine;
  }
  setUsageHook(data, bin, false);
  report.push(`${entry.path}: ${putBackJson(entry, data, 2)}`);
  delete manifest.settings;
}

// ── Windows PowerShell's execution policy ────────────────────────────────

/** Windows PowerShell 5.1 (tests point it at a stand-in). */
const windowsPowerShell = () => Deno.env.get("CC_STARSHIP_WINPS") ?? "powershell";
const isWindowsPowerShellProfile = (path: string) => /[\\/]WindowsPowerShell[\\/]/i.test(path);

/** Runs `command` in Windows PowerShell; its output lines, or null when it can't run. */
function windowsPowerShellLines(command: string): string[] | null {
  try {
    // Without a policy this process was started with (powershell -ExecutionPolicy …): the
    // answer must be what a new tab gets.
    const env = Deno.env.toObject();
    for (const k of Object.keys(env)) if (k.toLowerCase() === "psexecutionpolicypreference") delete env[k];
    const out = new Deno.Command(windowsPowerShell(), {
      args: ["-NoProfile", "-NonInteractive", "-Command", command],
      clearEnv: true,
      env,
      stdout: "piped",
      stderr: "null",
    }).outputSync();
    return out.success
      ? new TextDecoder().decode(out.stdout).trim().split(/\r?\n/).map((l) => l.trim())
      : null;
  } catch {
    return null;
  }
}

const POLICY = "Get-ExecutionPolicy; Get-ExecutionPolicy -Scope CurrentUser";

/**
 * Windows PowerShell runs no scripts on a fresh account, the profile included: our blocks
 * would never run, and each new tab would show an error. When one of them is in its profile,
 * scripts are allowed for this account (RemoteSigned, PowerShell 7's own default); uninstall
 * puts the setting back. Checked once per install.
 */
function allowProfileScripts(manifest: Manifest, report: string[]): void {
  if (manifest.executionPolicy || !allBlocks(manifest).some((e) => isWindowsPowerShellProfile(e.path))) {
    return;
  }
  manifest.executionPolicy = { prior: null };
  const [effective, currentUser] = windowsPowerShellLines(POLICY) ?? [];
  if (effective === "AllSigned") {
    report.push("Windows PowerShell runs only signed scripts here, so your profile doesn't run in it");
  }
  if (effective !== "Restricted" && effective !== "Undefined") return;
  const [now, nowUser] = windowsPowerShellLines(
    `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force -ErrorAction SilentlyContinue; ${POLICY}`,
  ) ?? [];
  if (nowUser === "RemoteSigned") manifest.executionPolicy = { prior: currentUser ?? "Undefined" };
  report.push(
    now === "RemoteSigned"
      ? "Windows PowerShell: scripts allowed for your account (RemoteSigned), so your profile runs"
      : "Windows PowerShell runs no scripts here (a policy set by your administrator), so your profile doesn't run in it",
  );
}

/** Puts back the execution policy we changed, unless you changed it since. */
function restoreProfileScripts(manifest: Manifest, report: string[]): void {
  const prior = manifest.executionPolicy?.prior;
  delete manifest.executionPolicy;
  if (!prior || windowsPowerShellLines(POLICY)?.[1] !== "RemoteSigned") return;
  windowsPowerShellLines(`Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy ${prior} -Force`);
  report.push(`Windows PowerShell: script setting for your account put back (${prior})`);
}

/** Brings the files in line with `state`: its preset, and each component on or off. */
function apply(state: InstalledState, manifest: Manifest, report: string[]): void {
  const p = preset(state.theme);
  if (Deno.env.get("CC_STARSHIP_PROFILES") === undefined && !state.profilePaths?.length) {
    // An empty list means the lookup failed (PowerShell slow to answer…): ask again next time.
    const found = shellProfiles();
    if (found.length) state.profilePaths = found;
    else delete state.profilePaths;
  }
  writeText(paths.barConfig(), barConfig(p));
  writeText(paths.state(), JSON.stringify(state, null, 2) + "\n");
  addPath(state, manifest, report);
  if (state.components.shell) {
    removePromptOff(manifest, report);
    addShell(p, state, manifest, report);
  } else {
    removeShell(manifest, report);
  }
  syncSettings(state, manifest, report);
  if (state.components.memory) addMemory(state, manifest, report);
  else removeMemory(manifest, report);
  // After memory: which profiles need the prompt-off block depends on it.
  if (!state.components.shell) syncPromptOff(state, manifest, report);
  allowProfileScripts(manifest, report);
  if (state.components.terminal) addTerminal(manifest, report);
  else removeTerminal(manifest, report);
  saveManifest(manifest);
}

// ── Public operations ────────────────────────────────────────────────────

export async function install(
  presetId: string,
  o: InstallOptions & { components?: Components; prefs?: Prefs },
): Promise<string[]> {
  preset(presetId);
  const legacy = legacyInstallDir();
  if (legacy !== installDir() && lstat(join(legacy, "manifest.json"))) {
    const command = isWindows
      ? `$env:CC_STARSHIP_HOME = '${legacy}'; & '${Deno.execPath()}' uninstall; Remove-Item Env:CC_STARSHIP_HOME`
      : `CC_STARSHIP_HOME='${legacy}' '${Deno.execPath()}' uninstall`;
    throw new Error(
      `an install made under the old name is still in ${legacy}. Remove it first with:\n  ${command}\n` +
        `then install again.`,
    );
  }
  const previous = readInstalled();
  const components = o.components ?? previous?.components ?? ALL_COMPONENTS;
  const prefs = o.prefs ?? previous?.prefs ?? DEFAULT_PREFS;
  if (components.bar || components.hook) readSettings(paths.claudeSettings()); // throws before anything is written
  const report: string[] = [];
  const manifest = readManifest() ?? { version: 1, installedAt: new Date().toISOString(), profiles: [] };
  Deno.mkdirSync(paths.backups(), { recursive: true });

  if (o.copySelf && Deno.execPath() !== o.bin) {
    // The installed copy may be running (the status bar, the panel that started this update).
    replaceBinary(Deno.execPath(), o.bin);
    report.push(`installed ${o.bin}`);
  }

  apply({ theme: presetId, starship: o.starship, bin: o.bin, components, prefs }, manifest, report);
  // A later Claude Code session or shell picks everything up; nothing to restart now.
  return await Promise.resolve(report);
}

function installed(): { state: InstalledState; manifest: Manifest } {
  const state = readInstalled();
  const manifest = readManifest();
  if (!state || !manifest) throw new Error("not installed yet: run install first");
  return { state, manifest };
}

export async function setTheme(presetId: string): Promise<string[]> {
  preset(presetId);
  const { state, manifest } = installed();
  const report: string[] = [];
  apply({ ...state, theme: presetId }, manifest, report);
  return await Promise.resolve(report);
}

/** Switches components on or off; each one switched off is restored exactly. */
export async function setComponents(components: Components): Promise<string[]> {
  const { state, manifest } = installed();
  // Throws before anything is written (switching both off still has to edit the file).
  if (components.bar || components.hook || manifest.settings) readSettings(paths.claudeSettings());
  const report: string[] = [];
  apply({ ...state, components }, manifest, report);
  return await Promise.resolve(report);
}

/** Saves the language and clock for dates; only the installed state changes. */
export async function setPrefs(prefs: Prefs): Promise<void> {
  const { state } = installed();
  writeText(paths.state(), JSON.stringify({ ...state, prefs }, null, 2) + "\n");
  await Promise.resolve();
}

export async function uninstall(): Promise<string[]> {
  const manifest = readManifest();
  if (!manifest) throw new Error(`nothing to uninstall: no manifest in ${installDir()}`);
  const report: string[] = [];
  removeTerminal(manifest, report);
  removePromptOff(manifest, report);
  removeMemory(manifest, report);
  removeShell(manifest, report);
  removePath(manifest, report);
  removeSettings(manifest, report, readInstalled()?.bin);
  restoreProfileScripts(manifest, report);
  // Their record is in the install folder: after this, nothing could remove them any more.
  for (const font of installedByUs()) report.push(...uninstallFont(font.id));
  removeInstallDir();
  report.push(`${installDir()}: removed`);
  return await Promise.resolve(report);
}

/** True when this process is the installed binary (Windows can't delete it while it runs). */
export function runningFromInstallDir(): boolean {
  return Deno.execPath().toLowerCase().startsWith(installDir().toLowerCase());
}

/** The V8 start-up caches compiled builds of this program keep in the temp folder. */
const STARTUP_CACHES = ["deno-compile-cc-starship*.cache", "deno-compile-starship-statusline*.cache"];

function removeInstallDir(): void {
  const dir = installDir();
  let locked = isWindows && runningFromInstallDir();
  if (locked) {
    // Windows keeps the running exe locked: remove everything else now.
    for (const entry of Deno.readDirSync(dir)) {
      if (entry.name !== "bin") Deno.removeSync(join(dir, entry.name), { recursive: true });
    }
  } else {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch (e) {
      // On Windows an older panel may still run from a renamed-aside cc-starship.exe.old-…: retried after exit.
      if (!isWindows) throw e;
      locked = true;
    }
  }
  afterExit(locked ? dir : null);
}

/**
 * Once this program has exited (it may still write its own start-up cache then): removes
 * `dir` if given, retrying for up to a minute, and the start-up caches.
 */
function afterExit(dir: string | null): void {
  const tmp = Deno.env.get(isWindows ? "TEMP" : "TMPDIR") ?? (isWindows ? "" : "/tmp");
  if (!isWindows) {
    new Deno.Command("/bin/sh", {
      args: ["-c", `sleep 1; cd "$1" && rm -f ${STARTUP_CACHES.join(" ")}`, "sh", tmp],
      stdin: "null",
      stdout: "null",
      stderr: "null",
      detached: true, // or it ends when this program does
    }).spawn().unref();
    return;
  }
  const script = join(tmp || dir || ".", `cc-starship-cleanup-${Deno.pid}.cmd`);
  const retry = dir
    ? [
      "set n=0",
      ":retry",
      `rmdir /s /q "${dir}" 2>nul`,
      `if not exist "${dir}" goto done`,
      "set /a n+=1",
      "if %n% geq 60 goto done",
      "ping -n 2 127.0.0.1 >nul",
      "goto retry",
      ":done",
    ]
    : ["ping -n 2 127.0.0.1 >nul"];
  const caches = STARTUP_CACHES.map((c) => `del /q "${join(tmp, c)}" 2>nul`);
  Deno.writeTextFileSync(script, ["@echo off", ...retry, ...caches, 'del "%~f0"', ""].join("\r\n"));
  // `start /min` gives the script its own console, so closing this window doesn't stop it.
  new Deno.Command("cmd", {
    args: [`/c start "" /min cmd /c "${script}"`],
    windowsRawArguments: true,
    stdin: "null",
    stdout: "null",
    stderr: "null",
    detached: true, // or Windows ends it when this program exits
  }).spawn().unref();
}
