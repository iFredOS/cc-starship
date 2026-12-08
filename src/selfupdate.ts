// Updating from inside the program: download the newer release for this machine, check it against the
// release's SHA256SUMS.txt, then let it install itself (`<new> install`), which keeps look and settings.
import { mkdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { RELEASES } from "./update.ts";

/** The release file for a build target: cc-starship-<target>, plus .exe on Windows. */
export function assetName(target = Deno.build.target, os: string = Deno.build.os): string {
  return `cc-starship-${target}${os === "windows" ? ".exe" : ""}`;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function get(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`${url}: HTTP ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Downloads release `version`'s file for this machine into `dir` and returns its path, named
 * cc-starship-… (the name the installer wants). Throws, writing nothing, unless its SHA-256 matches
 * the release's SHA256SUMS.txt.
 */
export async function downloadRelease(
  version: string,
  dir: string,
  o: { base?: string; name?: string } = {},
): Promise<string> {
  const base = `${o.base ?? RELEASES}/download/v${version}`;
  const name = o.name ?? assetName();
  const [bytes, sums] = await Promise.all([get(`${base}/${name}`), get(`${base}/SHA256SUMS.txt`)]);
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
 * first renamed aside (allowed while it runs) and removed on a later update.
 */
export function replaceBinary(source: string, bin: string): void {
  const dir = dirname(bin);
  mkdirSync(dir, { recursive: true });
  for (const entry of Deno.readDirSync(dir)) {
    if (entry.name.startsWith(`${basename(bin)}.old-`)) {
      try {
        Deno.removeSync(join(dir, entry.name));
      } catch {
        // still running: next time
      }
    }
  }
  const fresh = `${bin}.new-${Deno.pid}`;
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
      renameSync(aside, bin);
      throw e2;
    }
  }
}

/**
 * Downloads release `version` and runs its installer, which keeps the look and settings. Returns
 * false (after logging why) when anything fails; the installed program is then unchanged.
 */
export async function updateFromRelease(version: string, log: (line: string) => void): Promise<boolean> {
  const dir = Deno.makeTempDirSync({ prefix: "cc-starship-update-" });
  try {
    log(`downloading cc-starship ${version}…`);
    const file = await downloadRelease(version, dir);
    log("SHA-256 checked; installing…");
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
      // Windows keeps a just-run .exe locked for a moment; the temp folder gets cleaned later
    }
  }
}
