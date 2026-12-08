// Updating from inside the program: download the newer release for this machine, check its signed
// SHA256SUMS.txt (see signing.ts), then let it install itself (`<new> install`), which keeps look and settings.
import { mkdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { verifyRelease } from "./signing.ts";
import { compareVersions } from "./starship.ts";
import { RELEASES } from "./update.ts";
import { VERSION } from "./version.ts";

/** The release file for a build target: cc-starship-<target>, plus .exe on Windows. */
export function assetName(target = Deno.build.target, os: string = Deno.build.os): string {
  return `cc-starship-${target}${os === "windows" ? ".exe" : ""}`;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Waiting longer than this for the next piece of a download gives up (a slow line still finishes). */
const STALL_MS = 30_000;

/** The whole body of `url`; gives up when the server sends nothing for `stallMs`. */
async function get(url: string, stallMs = STALL_MS): Promise<Uint8Array> {
  const abort = new AbortController();
  let timer = setTimeout(() => abort.abort(), stallMs);
  const fresh = () => {
    clearTimeout(timer);
    timer = setTimeout(() => abort.abort(), stallMs);
  };
  try {
    const res = await fetch(url, { signal: abort.signal });
    fresh(); // the stall clock starts again for the body
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`${url}: HTTP ${res.status}`);
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of res.body ?? []) {
      fresh();
      parts.push(part);
      size += part.length;
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
    return bytes;
  } catch (e) {
    if (abort.signal.aborted) {
      throw new Error(`${url}: the download stopped (nothing for ${stallMs / 1000} s)`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Downloads release `version`'s file for this machine into `dir` and returns its path, named
 * cc-starship-… (the name the installer wants). Throws, writing nothing, unless the release's
 * SHA256SUMS.txt carries the release key's signature (SHA256SUMS.txt.sig) and the file matches it.
 */
export async function downloadRelease(
  version: string,
  dir: string,
  o: { base?: string; name?: string; stallMs?: number; publicKey?: string } = {},
): Promise<string> {
  const base = `${o.base ?? RELEASES}/download/v${version}`;
  const name = o.name ?? assetName();
  // The small sums file first: when it is missing, the big download never starts.
  const sums = await get(`${base}/SHA256SUMS.txt`, o.stallMs);
  // A missing .sig (404) means unsigned; any other failure is reported as itself.
  const signature = await get(`${base}/SHA256SUMS.txt.sig`, o.stallMs).catch((e) => {
    if (e instanceof Error && e.message.endsWith("HTTP 404")) return new Uint8Array();
    throw e;
  });
  if (!(await verifyRelease(version, sums, new TextDecoder().decode(signature), o.publicKey))) {
    throw new Error(`release ${version} doesn't carry cc-starship's signature; not installed`);
  }
  const bytes = await get(`${base}/${name}`, o.stallMs);
  const expected = new TextDecoder().decode(sums).split(/\r?\n/)
    .map((line) => line.trim().split(/\s+\*?/))
    .find(([, file]) => file === name)?.[0]?.toLowerCase();
  if (!expected) throw new Error(`SHA256SUMS.txt of ${version} has no line for ${name}`);
  const actual = await sha256(bytes);
  if (actual !== expected) throw new Error(`${name} of ${version} doesn't match its SHA-256; not installed`);
  const file = join(dir, name);
  Deno.writeFileSync(file, bytes, { mode: 0o755 });
  return file;
}

/**
 * Puts `source` at `bin` without writing into the file a running program may be using: a copy next
 * to it, then a rename over it. Windows won't rename over a running .exe, so there the old one is
 * first renamed aside (allowed while it runs) and removed on a later update. Copies a failed swap
 * left behind (`.new-…`) go too.
 */
export function replaceBinary(source: string, bin: string): void {
  const dir = dirname(bin);
  mkdirSync(dir, { recursive: true });
  const fresh = `${bin}.new-${Deno.pid}`;
  for (const entry of Deno.readDirSync(dir)) {
    const leftover = [".old-", ".new-"].some((tail) => entry.name.startsWith(`${basename(bin)}${tail}`));
    if (leftover && join(dir, entry.name) !== fresh) {
      try {
        Deno.removeSync(join(dir, entry.name));
      } catch {
        // still running: next time
      }
    }
  }
  Deno.copyFileSync(source, fresh);
  if (Deno.build.os !== "windows") Deno.chmodSync(fresh, 0o755);
  try {
    renameSync(fresh, bin);
  } catch (e) {
    if (Deno.build.os !== "windows") throw e;
    const aside = `${bin}.old-${Date.now()}`;
    renameSync(bin, aside);
    try {
      renameSync(fresh, bin);
    } catch (e2) {
      try {
        renameSync(aside, bin);
      } catch {
        throw new Error(
          `couldn't put the new cc-starship in place (${e2 instanceof Error ? e2.message : e2}); ` +
            `the previous one is now ${aside}: rename it back to ${basename(bin)}`,
        );
      }
      throw e2;
    }
  }
}

/** Removes `cc-starship-update-*` folders in `tmp` older than a day (Windows may keep one locked). */
export function sweepUpdateDirs(tmp: string, now = Date.now()): void {
  try {
    for (const entry of Deno.readDirSync(tmp)) {
      if (!entry.isDirectory || !entry.name.startsWith("cc-starship-update-")) continue;
      const path = join(tmp, entry.name);
      try {
        if (now - (Deno.statSync(path).mtime?.getTime() ?? now) > 86_400_000) {
          Deno.removeSync(path, { recursive: true });
        }
      } catch {
        // still locked or already gone
      }
    }
  } catch {
    // no temp folder to look in
  }
}

/**
 * Downloads release `version` and runs its installer, which keeps the look and settings. Returns
 * false (after logging why) when anything fails. A failed download or check changes nothing; a
 * failure inside the installer may leave the new program in place with some files not yet rewritten.
 */
export async function updateFromRelease(version: string, log: (line: string) => void): Promise<boolean> {
  if (compareVersions(version, VERSION) <= 0) {
    log(`cc-starship ${version} isn't newer than this one (${VERSION}); nothing changed.`);
    return false;
  }
  const dir = Deno.makeTempDirSync({ prefix: "cc-starship-update-" });
  sweepUpdateDirs(dirname(dir));
  try {
    log(`downloading cc-starship ${version}…`);
    const file = await downloadRelease(version, dir);
    log("signature and SHA-256 checked; installing…");
    const out = await new Deno.Command(file, {
      args: ["install", "--no-starship-update"],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
    for (const line of text.split(/\r?\n/)) if (line.trim()) log(line);
    return out.success;
  } catch (e) {
    log(`update failed: ${e instanceof Error ? e.message : e}`);
    return false;
  } finally {
    try {
      Deno.removeSync(dir, { recursive: true });
    } catch {
      // Windows keeps a just-run .exe locked for a moment: the next update's sweepUpdateDirs removes it
    }
  }
}
