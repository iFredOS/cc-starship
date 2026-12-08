// Budget red flags for Claude: a local budget hub (see cost.ts) lists the open flags of a
// session's project in <dir>/sessions/<session_id>.json, or, before its first scan of the
// session, in <dir>/projects/<transcript folder>.json. The usage hook adds one line per flag.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubFresh, readJson, UUID } from "./cost.ts";

const MAX_FLAGS = 3;
const MAX_TEXT = 200;

interface Flag {
  id: string;
  text: string;
  updatedAt: string;
}

/** Claude Code's transcript folder name for a cwd: anything outside [A-Za-z0-9] becomes "-". */
export function projectFolder(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * One line, at most MAX_TEXT characters. Control characters become spaces; invisible ones (zero-width,
 * bidi overrides, Unicode tags) go: Claude reads them, a person checking the hub's file doesn't see them.
 */
function oneLine(text: string): string {
  const clean = text.replace(/\p{Cc}/gu, " ").replace(/[\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu, "")
    .replace(/\s+/g, " ").trim();
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 1)}…` : clean;
}

/** The open red flags in one hub file; null when the file isn't there (or isn't v1). */
function readFlags(file: string, now: number): Flag[] | null {
  const data = readJson(file);
  if (!data || data.v !== 1) return null;
  if (!Array.isArray(data.flags)) return [];
  const flags: Flag[] = [];
  for (const f of data.flags) {
    if (!f || typeof f !== "object") continue;
    const { id, severity, text, updated_at, expires_at } = f as Record<string, unknown>;
    if (typeof id !== "string" || typeof text !== "string" || typeof updated_at !== "string") continue;
    if (severity !== "red") continue;
    if (expires_at !== undefined && !(Date.parse(String(expires_at)) > now)) continue;
    flags.push({ id, text: oneLine(text), updatedAt: updated_at });
  }
  return flags;
}

function readTold(file: string): Record<string, string> {
  const told = readJson(file);
  return told && !Array.isArray(told) ? told as Record<string, string> : {};
}

function saveTold(file: string, told: Record<string, string>): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${Deno.pid}`;
    writeFileSync(tmp, JSON.stringify(told));
    renameSync(tmp, file);
  } catch {
    // The flag is told again next prompt: better twice than never.
  }
}

export interface FlagOptions {
  /** The budget hub's folder; none means no flags. */
  dir?: string;
  sessionId?: string;
  cwd?: string;
  /** Where this session remembers which flags (id and level) it was already told. */
  toldFile: string;
  now: number;
}

/**
 * "⚑ budget: <text>" for each open red flag this session hasn't been told at its current level
 * (the hub moves updated_at only when a flag first holds or gets worse). Nothing when the hub's
 * last scan is late: a flag may have cleared since.
 */
export function budgetFlagLines(o: FlagOptions): string[] {
  if (!o.dir || !hubFresh(o.dir, o.now)) return [];
  const session = o.sessionId && UUID.test(o.sessionId)
    ? readFlags(join(o.dir, "sessions", `${o.sessionId}.json`), o.now)
    : null;
  const flags = session ??
    (o.cwd ? readFlags(join(o.dir, "projects", `${projectFolder(o.cwd)}.json`), o.now) : null);
  if (!flags?.length) return [];
  const told = readTold(o.toldFile);
  const fresh = flags.filter((f) => told[f.id] !== f.updatedAt).slice(0, MAX_FLAGS);
  if (!fresh.length) return [];
  for (const f of fresh) told[f.id] = f.updatedAt;
  saveTold(o.toldFile, told);
  return fresh.map((f) => `⚑ budget: ${f.text}`);
}
