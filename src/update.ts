// Is there a newer cc-starship? Asked at most once a day, by a background process:
// the status bar and the panel only read the saved answer, so they never wait on the network.
import { dirname } from "node:path";
import { compareVersions } from "./starship.ts";

export const RELEASES = "https://github.com/iFredOS/cc-starship/releases";
const DAY = 24 * 60 * 60 * 1000;

const writeText = (path: string, text: string) => {
  Deno.mkdirSync(dirname(path), { recursive: true });
  Deno.writeTextFileSync(path, text);
};

export interface UpdateCache {
  /** When the last check started (ms). */
  checked: number;
  /** The newest release then; null when there was none to see (the repo is private, say). */
  latest: string | null;
}

export function readUpdateCache(file: string): UpdateCache | null {
  try {
    const c = JSON.parse(Deno.readTextFileSync(file));
    return typeof c?.checked === "number" ? { checked: c.checked, latest: c.latest ?? null } : null;
  } catch {
    return null;
  }
}

/**
 * Saves a check's answer. `latest` undefined means GitHub couldn't be reached: the last
 * version known is kept.
 */
export function saveUpdateCheck(file: string, latest: string | null | undefined, now = Date.now()): void {
  const known = latest === undefined ? readUpdateCache(file)?.latest ?? null : latest;
  writeText(file, JSON.stringify({ checked: now, latest: known }) + "\n");
}

/** The release newer than `current` the last check found, if any. */
export function newerVersion(cache: UpdateCache | null, current: string): string | null {
  return cache?.latest && compareVersions(cache.latest, current) > 0 ? cache.latest : null;
}

/** A day since the last check (or none yet, or a clock set back since). */
export const checkDue = (cache: UpdateCache | null, now = Date.now()) =>
  !cache || now - cache.checked >= DAY || cache.checked > now;

/** A downloaded copy newer than the installed one offers to replace it (never a downgrade). */
export const offerUpdate = (running: string, installed: string | null) =>
  installed !== null && compareVersions(running, installed) > 0;

/**
 * The version in a cc-starship's `--version` output: a bare "1.1.0" (1.0 to 1.2) or the line
 * "cc-starship 1.3.0 (176 · fae1f44) release · …" (1.3 on).
 */
export function parseVersionOutput(text: string): string | null {
  return text.trim().match(/^(?:cc-starship )?(\d+\.\d+\.\d+)(?:$| \()/)?.[1] ?? null;
}

/** The version a cc-starship program reports, or null when it can't be run. */
export async function versionOf(bin: string): Promise<string | null> {
  try {
    const out = await new Deno.Command(bin, { args: ["--version"], stdout: "piped", stderr: "null" })
      .output();
    return parseVersionOutput(new TextDecoder().decode(out.stdout));
  } catch {
    return null;
  }
}

/** The version in where github.com/…/releases/latest redirects, or null when it shows none. */
export function tagFromLocation(location: string | null): string | null {
  return location?.match(/\/releases\/tag\/v?(\d+\.\d+\.\d+)$/)?.[1] ?? null;
}

/**
 * GitHub's newest release: null when it shows none (a 404), undefined when it can't be reached or
 * answers anything else (a rate limit, an outage, a Wi-Fi login page), so the cached answer stays.
 */
export async function lookUpLatest(releases = RELEASES): Promise<string | null | undefined> {
  try {
    const res = await fetch(`${releases}/latest`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel();
    if (res.status === 404) return null;
    if (res.status < 300 || res.status >= 400) return undefined;
    // With no release GitHub redirects to the releases list; a redirect elsewhere is a login page.
    const location = res.headers.get("location") ?? "";
    return tagFromLocation(location) ?? (/\/releases\/?$/.test(location) ? null : undefined);
  } catch {
    return undefined;
  }
}

/** Asks GitHub for the newest release and saves the answer (the cached one when unreachable). */
export async function checkForUpdate(file: string): Promise<string | null> {
  saveUpdateCheck(file, await lookUpLatest());
  return readUpdateCache(file)?.latest ?? null;
}

/** A check asked for by hand: looks right away, saves the answer, and says what to tell the user. */
export async function checkNow(
  file: string,
  current: string,
  lookUp: () => Promise<string | null | undefined> = lookUpLatest,
): Promise<{ newer: string | null; message: string }> {
  const latest = await lookUp();
  const cache = {
    checked: Date.now(),
    latest: latest === undefined ? readUpdateCache(file)?.latest ?? null : latest,
  };
  try {
    saveUpdateCheck(file, latest);
  } catch {
    // The answer still counts when it can't be saved (a read-only file, a full disk).
  }
  const newer = newerVersion(cache, current);
  if (newer) return { newer, message: "" };
  if (latest === undefined) return { newer, message: "Couldn't reach GitHub; try again later." };
  if (latest === null) return { newer, message: `GitHub shows no release; ${current} stays.` };
  return { newer, message: `cc-starship ${current} is the newest.` };
}

/**
 * When a check is due, starts one in a background process (`<bin> check-update`) and
 * returns at once. The due time is moved first, so status bar renders meanwhile don't
 * start more.
 */
export function checkInBackground(file: string, bin: string, now = Date.now()): void {
  const cache = readUpdateCache(file);
  if (!checkDue(cache, now)) return;
  try {
    writeText(file, JSON.stringify({ checked: now, latest: cache?.latest ?? null }) + "\n");
    new Deno.Command(bin, {
      args: ["check-update"],
      stdin: "null",
      stdout: "null",
      stderr: "null",
      detached: true, // or it ends with the status bar render that started it
    }).spawn().unref();
  } catch {
    // no check today; the bar is drawn all the same
  }
}
