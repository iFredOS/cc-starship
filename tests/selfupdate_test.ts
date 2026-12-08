import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "node:path";
import {
  assetName,
  downloadRelease,
  replaceBinary,
  sweepUpdateDirs,
  updateFromRelease,
} from "../src/selfupdate.ts";
import { signRelease } from "../src/signing.ts";
import { VERSION } from "../src/version.ts";
import { tempDir, testKeys } from "./helpers.ts";

const KEYS = await testKeys();

Deno.test("asset name: the release file for this machine", () => {
  assertEquals(assetName("aarch64-apple-darwin", "darwin"), "cc-starship-aarch64-apple-darwin");
  assertEquals(assetName("x86_64-apple-darwin", "darwin"), "cc-starship-x86_64-apple-darwin");
  assertEquals(assetName("x86_64-pc-windows-msvc", "windows"), "cc-starship-x86_64-pc-windows-msvc.exe");
});

async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const bytesOf = (b: Uint8Array | string) => typeof b === "string" ? new TextEncoder().encode(b) : b;

/**
 * A local release server: /download/v<version>/<file>. Each SHA256SUMS.txt gets a .sig made with
 * `signer` (the test key unless given; null serves none) for its folder's version, or `signAs`'s, over
 * `signedSums` when given (else the sums served); `sigStatus` answers the .sig with that HTTP error.
 */
function releaseServer(
  files: Record<string, Uint8Array<ArrayBuffer> | string>,
  o: { signer?: Uint8Array | null; signAs?: string; signedSums?: string; sigStatus?: number } = {},
) {
  const signer = o.signer === undefined ? KEYS.privateKey : o.signer;
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, async (req) => {
    const path = new URL(req.url).pathname;
    const sumsPath = path.replace(/\.sig$/, "");
    if (path.endsWith(".sig") && o.sigStatus) return new Response("error", { status: o.sigStatus });
    if (path.endsWith(".sig") && signer && files[sumsPath] !== undefined) {
      const version = o.signAs ?? path.match(/\/v([^/]+)\//)![1];
      return new Response(await signRelease(version, bytesOf(o.signedSums ?? files[sumsPath]), signer));
    }
    const body = files[path];
    return body === undefined ? new Response("nope", { status: 404 }) : new Response(body);
  });
  return { base: `http://127.0.0.1:${server.addr.port}`, close: () => server.shutdown() };
}

const NAME = "cc-starship-aarch64-apple-darwin";
const BIN = new TextEncoder().encode("new program bytes");

Deno.test("download: the file lands in a cc-starship-… file once its SHA-256 matches", async () => {
  const sums = `${await sha256(BIN)}  ${NAME}\n0000  cc-starship-x86_64-apple-darwin\n`;
  const srv = releaseServer({
    [`/download/v1.7.0/${NAME}`]: BIN,
    "/download/v1.7.0/SHA256SUMS.txt": sums,
  });
  try {
    const dir = tempDir();
    const file = await downloadRelease("1.7.0", dir, {
      base: srv.base,
      name: NAME,
      publicKey: KEYS.publicKey,
    });
    assertEquals(file, join(dir, NAME));
    assertEquals(Deno.readFileSync(file), BIN);
    if (Deno.build.os !== "windows") assert((Deno.statSync(file).mode! & 0o111) !== 0, "executable");
  } finally {
    await srv.close();
  }
});

Deno.test("download: a checksum mismatch or a missing line refuses, and leaves no file", async () => {
  for (
    const [sums, says] of [
      [`${"0".repeat(64)}  ${NAME}\n`, "doesn't match its SHA-256"],
      [`${await sha256(BIN)}  other-file\n`, "has no line for"],
    ]
  ) {
    const srv = releaseServer({
      [`/download/v1.7.0/${NAME}`]: BIN,
      "/download/v1.7.0/SHA256SUMS.txt": sums,
    });
    try {
      const dir = tempDir();
      await assertRejects(
        () => downloadRelease("1.7.0", dir, { base: srv.base, name: NAME, publicKey: KEYS.publicKey }),
        Error,
        says,
      );
      assertEquals([...Deno.readDirSync(dir)].length, 0);
    } finally {
      await srv.close();
    }
  }
});

Deno.test("download: an HTTP error refuses", async () => {
  const srv = releaseServer({});
  try {
    await assertRejects(
      () => downloadRelease("1.7.0", tempDir(), { base: srv.base, name: NAME, publicKey: KEYS.publicKey }),
      Error,
      "HTTP 404",
    );
  } finally {
    await srv.close();
  }
});

Deno.test("replace: the installed file gets the new bytes, through a rename", () => {
  const dir = tempDir();
  const bin = join(dir, "cc-starship");
  const source = join(dir, "cc-starship-new");
  Deno.writeTextFileSync(bin, "old");
  Deno.writeTextFileSync(source, "new");
  // A process still running the old file keeps it: the new one must arrive by rename, not by
  // writing into the old file. A hard link sees writes into the file but not a rename over it.
  const runningCopy = join(dir, "running");
  Deno.linkSync(bin, runningCopy);
  replaceBinary(source, bin);
  assertEquals(Deno.readTextFileSync(bin), "new");
  assertEquals(Deno.readTextFileSync(runningCopy), "old");
  assertEquals(Deno.readTextFileSync(source), "new", "the source stays");
  assertEquals([...Deno.readDirSync(dir)].map((e) => e.name).sort(), [
    "cc-starship",
    "cc-starship-new",
    "running",
  ]);
});

Deno.test("replace: works when nothing is installed yet", () => {
  const dir = tempDir();
  const source = join(dir, "src");
  Deno.writeTextFileSync(source, "new");
  replaceBinary(source, join(dir, "bin", "cc-starship"));
  assertEquals(Deno.readTextFileSync(join(dir, "bin", "cc-starship")), "new");
});

Deno.test("replace: leftovers of an earlier swap are cleaned up", () => {
  const dir = tempDir();
  const bin = join(dir, "cc-starship.exe");
  Deno.writeTextFileSync(bin, "old");
  Deno.writeTextFileSync(`${bin}.old-123`, "older");
  const source = join(dir, "src");
  Deno.writeTextFileSync(source, "new");
  replaceBinary(source, bin);
  assert(![...Deno.readDirSync(dir)].some((e) => e.name.includes(".old-123")));
});

/** A server that sends `BIN` one byte at a time, `gapMs` apart (or stops after the first when `stall`). */
function slowServer(gapMs: number, stall = false) {
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, async (req) => {
    const path = new URL(req.url).pathname;
    const sums = `${await sha256(BIN)}  ${NAME}\n`;
    if (path.endsWith("SHA256SUMS.txt")) return new Response(sums);
    if (path.endsWith("SHA256SUMS.txt.sig")) {
      return new Response(await signRelease("1.7.0", new TextEncoder().encode(sums), KEYS.privateKey));
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        let i = 0;
        const step = () => {
          if (i >= BIN.length) return c.close();
          c.enqueue(BIN.subarray(i, i + 1));
          i += 1;
          if (!stall) timer = setTimeout(step, gapMs);
        };
        step();
      },
      cancel() {
        clearTimeout(timer);
      },
    });
    return new Response(body);
  });
  return { base: `http://127.0.0.1:${server.addr.port}`, close: () => server.shutdown() };
}

Deno.test("download: slow but steady is fine; a download that stops gives up (review 1.7.0, #6)", async () => {
  const steady = slowServer(40); // 17 one-byte pieces, 40 ms apart: 680 ms in all, past the 400 ms stall limit
  try {
    const file = await downloadRelease("1.7.0", tempDir(), {
      base: steady.base,
      name: NAME,
      stallMs: 400,
      publicKey: KEYS.publicKey,
    });
    assertEquals(Deno.readFileSync(file), BIN);
  } finally {
    await steady.close();
  }
  const stalled = slowServer(0, true);
  try {
    const dir = tempDir();
    await assertRejects(
      () =>
        downloadRelease("1.7.0", dir, {
          base: stalled.base,
          name: NAME,
          stallMs: 150,
          publicKey: KEYS.publicKey,
        }),
      Error,
      "stopped",
    );
    assertEquals([...Deno.readDirSync(dir)].length, 0);
  } finally {
    await stalled.close();
  }
});

Deno.test("replace: a .new- file left by an earlier failed swap is removed (review 1.7.0, #7)", () => {
  const dir = tempDir();
  const bin = join(dir, "cc-starship");
  Deno.writeTextFileSync(bin, "old");
  Deno.writeTextFileSync(`${bin}.new-1`, "half written");
  const source = join(tempDir(), "cc-starship-x");
  Deno.writeTextFileSync(source, "new");
  replaceBinary(source, bin);
  assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), ["cc-starship"]);
  assertEquals(Deno.readTextFileSync(bin), "new");
});

Deno.test("sweep: update folders older than a day go; fresh ones and others stay (review 1.7.0, #7)", () => {
  const tmp = tempDir();
  const now = Date.now();
  for (const name of ["cc-starship-update-old", "cc-starship-update-new", "something-else-old"]) {
    Deno.mkdirSync(join(tmp, name));
    Deno.writeTextFileSync(join(tmp, name, "cc-starship.exe"), "x");
  }
  const twoDaysAgo = new Date(now - 2 * 86_400_000);
  Deno.utimeSync(join(tmp, "cc-starship-update-old"), twoDaysAgo, twoDaysAgo);
  Deno.utimeSync(join(tmp, "something-else-old"), twoDaysAgo, twoDaysAgo);
  sweepUpdateDirs(tmp, now);
  assertEquals(
    [...Deno.readDirSync(tmp)].map((e) => e.name).sort(),
    ["cc-starship-update-new", "something-else-old"],
  );
});

Deno.test("cc-starship update: refuses when nothing is installed, and writes nothing (review 1.7.0, #2)", async () => {
  const home = tempDir();
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", new URL("../src/main.ts", import.meta.url).pathname, "update"],
    env: {
      HOME: home,
      USERPROFILE: home,
      CC_STARSHIP_HOME: join(home, "install"),
      HTTPS_PROXY: "http://127.0.0.1:9", // nothing listens there: no network
      DENO_DIR: tempDir(), // Deno's own cache, kept out of the home checked below
    },
    clearEnv: false,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
  assertEquals(out.code, 1, text);
  assert(text.includes("isn't installed"), text);
  assertEquals([...Deno.readDirSync(home)].map((e) => e.name), []);
});

Deno.test("download: a release without a valid signature is refused before the big download (signed releases)", async () => {
  const sums = `${await sha256(BIN)}  ${NAME}\n`;
  const files = { [`/download/v1.99.0/${NAME}`]: BIN, "/download/v1.99.0/SHA256SUMS.txt": sums };
  const other = await testKeys();
  const cases: [string, Parameters<typeof releaseServer>[1], string | undefined][] = [
    ["unsigned", { signer: null }, KEYS.publicKey],
    ["signed by another key", { signer: other.privateKey }, KEYS.publicKey],
    // An older release's genuine files and signature, re-served under a newer tag.
    ["an old release's signature under a new version", { signAs: "1.7.0" }, KEYS.publicKey],
    ["sums changed after signing", { signedSums: `${"0".repeat(64)}  ${NAME}\n` }, KEYS.publicKey],
    // Signed with the test key, checked with the key built into the program (no publicKey given).
    ["not signed with the built-in release key", {}, undefined],
  ];
  for (const [why, how, publicKey] of cases) {
    let assetAsked = false;
    const srv = releaseServer(files, how);
    const watched = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (req) => {
      if (req.url.endsWith(NAME)) assetAsked = true;
      return fetch(`${srv.base}${new URL(req.url).pathname}`);
    });
    try {
      const dir = tempDir();
      await assertRejects(
        () =>
          downloadRelease("1.99.0", dir, {
            base: `http://127.0.0.1:${watched.addr.port}`,
            name: NAME,
            publicKey,
          }),
        Error,
        "signature",
        why,
      );
      assertEquals([...Deno.readDirSync(dir)].length, 0, why);
      assertEquals(assetAsked, false, `${why}: the program file isn't even downloaded`);
    } finally {
      await watched.shutdown();
      await srv.close();
    }
  }
});

Deno.test("download: a server error on the .sig says so (only a missing .sig means unsigned)", async () => {
  const sums = `${await sha256(BIN)}  ${NAME}\n`;
  const srv = releaseServer(
    { [`/download/v1.7.0/${NAME}`]: BIN, "/download/v1.7.0/SHA256SUMS.txt": sums },
    { sigStatus: 503 },
  );
  try {
    await assertRejects(
      () => downloadRelease("1.7.0", tempDir(), { base: srv.base, name: NAME, publicKey: KEYS.publicKey }),
      Error,
      "HTTP 503",
    );
  } finally {
    await srv.close();
  }
});

Deno.test("update: never to the running version or an older one, and nothing is downloaded", async () => {
  const log: string[] = [];
  assertEquals(await updateFromRelease("0.1.0", (l) => log.push(l)), false);
  assertEquals(await updateFromRelease(VERSION, (l) => log.push(l)), false, "the running version itself");
  assert(log.join("\n").includes("isn't newer"), log.join("\n"));
  assert(!log.join("\n").includes("downloading"), log.join("\n"));
});
