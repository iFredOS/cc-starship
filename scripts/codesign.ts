// Developer ID signing for the Mac binaries, shared by scripts/build.ts (every build) and
// scripts/release.ts (which adds Apple's timestamp and notarizes).
import { basename } from "node:path";

const ENTITLEMENTS = new URL("entitlements.plist", import.meta.url).pathname;

function run(cmd: string, args: string[]): string {
  const out = new Deno.Command(cmd, { args, stdout: "piped", stderr: "piped" }).outputSync();
  const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd} ${args.join(" ")} failed:\n${text}`);
  return text;
}

/** This Mac's "Developer ID Application" identity, or null (another computer, a contributor's Mac). */
export function developerId(): string | null {
  if (Deno.build.os !== "darwin") return null;
  return run("security", ["find-identity", "-v", "-p", "codesigning"])
    .match(/"(Developer ID Application: [^"]+)"/)?.[1] ?? null;
}

/**
 * Signs `file` with `id`, hardened runtime, and checks the result. The identifier is the release file's
 * name, so firewalls and macOS see a test build and the installed program as the same app; unsigned
 * builds are a new unknown program each time (Little Snitch asked about every one).
 */
export function signMac(file: string, id: string, opts: { timestamp: boolean }): void {
  run("codesign", [
    "--force",
    "--options",
    "runtime",
    opts.timestamp ? "--timestamp" : "--timestamp=none",
    "--identifier",
    basename(file),
    "--entitlements",
    ENTITLEMENTS,
    "-s",
    id,
    file,
  ]);
  run("codesign", ["--verify", "--strict", "--verbose=2", file]);
  const details = run("codesign", ["-dv", "--verbose=2", file]);
  if (!details.includes("Authority=Developer ID Application") || !details.includes("(runtime)")) {
    throw new Error(`${file}: not a Developer ID, hardened-runtime signature:\n${details}`);
  }
}
