// Turns a fresh `deno task build` into release files, every time the same way (deno task release):
//   1. Mac binaries: Developer ID signature, hardened runtime, secure timestamp, then Apple notarization.
//   2. Each binary runs (--version; the Intel one through Rosetta).
//   3. dist/SHA256SUMS.txt for the three binaries.
//   4. dist/SHA256SUMS.txt.sig: the release key's signature of the version and the sums, which the
//      updater requires (src/signing.ts).
// Refuses to start with uncommitted changes or a build that isn't VERSION from a clean commit.
// Needs, on the maintainer's Mac: a "Developer ID Application" identity, ~/bin/notary (App Store Connect
// API key), and the release key in ~/.config/cc-starship-release/release-key.pk8 or the login keychain
// (item cc-starship-release-key). Stops at the first failure; nothing is uploaded here.
import { join } from "node:path";
import { signRelease, verifyRelease } from "../src/signing.ts";
import { VERSION } from "../src/version.ts";

const DIST = new URL("../dist/", import.meta.url).pathname;
const MACS = ["cc-starship-aarch64-apple-darwin", "cc-starship-x86_64-apple-darwin"];
const ALL = [...MACS, "cc-starship-x86_64-pc-windows-msvc.exe"];
const ENTITLEMENTS = new URL("entitlements.plist", import.meta.url).pathname;
const HOME = Deno.env.get("HOME") ?? "";

function run(cmd: string, args: string[], quiet = false): string {
  const out = new Deno.Command(cmd, { args, stdout: "piped", stderr: "piped" }).outputSync();
  const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd} ${args.join(" ")} failed:\n${text}`);
  if (!quiet && text.trim()) console.log(text.trim());
  return text;
}

function step(title: string) {
  console.log(`\n== ${title}`);
}

function identity(): string {
  const found = run("security", ["find-identity", "-v", "-p", "codesigning"], true)
    .match(/"(Developer ID Application: [^"]+)"/)?.[1];
  if (!found) throw new Error("no Developer ID Application identity in the keychain");
  return found;
}

function releaseKey(): Uint8Array {
  const file = join(HOME, ".config", "cc-starship-release", "release-key.pk8");
  try {
    return Deno.readFileSync(file);
  } catch {
    const b64 = run("security", ["find-generic-password", "-s", "cc-starship-release-key", "-w"], true)
      .trim();
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  }
}

const git = (...args: string[]) =>
  run("git", ["-C", new URL("..", import.meta.url).pathname, ...args], true).trim();

step("checks before signing");
if (git("status", "--porcelain")) {
  throw new Error("uncommitted changes: commit first, then deno task release");
}
for (const old of ["SHA256SUMS.txt", "SHA256SUMS.txt.sig"]) {
  try {
    Deno.removeSync(join(DIST, old));
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
}
for (const name of ALL) Deno.statSync(join(DIST, name)); // built first
const expected = `cc-starship ${VERSION} (`;
const line = run(join(DIST, MACS[0]), ["--version"], true).trim();
if (!line.startsWith(expected) || line.includes("-modified")) {
  throw new Error(`the build says "${line}": expected ${VERSION} from a clean commit`);
}
try {
  run("arch", ["-x86_64", "/usr/bin/true"], true);
} catch {
  throw new Error("Rosetta is needed to run the Intel build: softwareupdate --install-rosetta");
}
console.log(line);

step("sign the Mac binaries");
const id = identity();
for (const name of MACS) {
  const file = join(DIST, name);
  run("codesign", [
    "--force",
    "--options",
    "runtime",
    "--timestamp",
    "--entitlements",
    ENTITLEMENTS,
    "-s",
    id,
    file,
  ]);
  run("codesign", ["--verify", "--strict", "--verbose=2", file]);
  const details = run("codesign", ["-dv", "--verbose=2", file], true);
  if (!details.includes("Authority=Developer ID Application") || !details.includes("(runtime)")) {
    throw new Error(`${name}: not a Developer ID, hardened-runtime signature:\n${details}`);
  }
}

step("notarize");
// ditto archives one source: both binaries go in a folder first.
const work = Deno.makeTempDirSync({ prefix: "cc-starship-notarize-" });
const folder = join(work, `cc-starship-${VERSION}-mac`);
Deno.mkdirSync(folder);
for (const name of MACS) Deno.copyFileSync(join(DIST, name), join(folder, name));
const zip = join(work, "cc-starship-mac.zip");
run("ditto", ["-c", "-k", "--keepParent", folder, zip]);
// JSON from stdout only: notarytool may print warnings on stderr.
const submitted = new Deno.Command(join(HOME, "bin", "notary"), {
  args: ["submit", zip, "--wait", "--output-format", "json"],
  stdout: "piped",
  stderr: "piped",
}).outputSync();
const submitOut = new TextDecoder().decode(submitted.stdout);
let notary: { id?: string; status?: string } = {};
try {
  notary = JSON.parse(submitOut);
} catch {
  throw new Error(
    `notarization: unreadable answer\n${submitOut}\n${new TextDecoder().decode(submitted.stderr)}`,
  );
}
if (notary.status !== "Accepted") {
  const log = notary.id ? run(join(HOME, "bin", "notary"), ["log", notary.id], true) : "";
  throw new Error(`notarization: ${notary.status ?? "no answer"}\n${log}`);
}
console.log(`accepted (submission ${notary.id})`);
Deno.removeSync(work, { recursive: true });

step("run each binary");
run(join(DIST, MACS[0]), ["--version"]);
run("arch", ["-x86_64", join(DIST, MACS[1]), "--version"]);

step("SHA256SUMS.txt");
run("sh", ["-c", `cd "${DIST}" && shasum -a 256 ${ALL.join(" ")} > SHA256SUMS.txt && cat SHA256SUMS.txt`]);

step("SHA256SUMS.txt.sig");
const sums = Deno.readFileSync(join(DIST, "SHA256SUMS.txt"));
const signature = await signRelease(VERSION, sums, releaseKey());
if (!(await verifyRelease(VERSION, sums, signature))) {
  throw new Error("the release key doesn't match RELEASE_PUBLIC_KEY in src/signing.ts");
}
Deno.writeTextFileSync(join(DIST, "SHA256SUMS.txt.sig"), `${signature}\n`);
console.log("signed; checks out with the key built into cc-starship");
console.log(
  `\nUpload: ${[...ALL, "SHA256SUMS.txt", "SHA256SUMS.txt.sig"].map((n) => `dist/${n}`).join(" ")}`,
);
