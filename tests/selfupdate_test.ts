import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "node:path";
import { assetName, downloadRelease, replaceBinary, sweepUpdateDirs } from "../src/selfupdate.ts";
import { tempDir } from "./helpers.ts";

Deno.test("asset name: the release file for this machine", () => {
  assertEquals(assetName("aarch64-apple-darwin", "darwin"), "cc-starship-aarch64-apple-darwin");
  assertEquals(assetName("x86_64-apple-darwin", "darwin"), "cc-starship-x86_64-apple-darwin");
  assertEquals(assetName("x86_64-pc-windows-msvc", "windows"), "cc-starship-x86_64-pc-windows-msvc.exe");
});

async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A local release server: /download/v<version>/<file>. */
function releaseServer(files: Record<string, Uint8Array<ArrayBuffer> | string>) {
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (req) => {
    const path = new URL(req.url).pathname;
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
    const file = await downloadRelease("1.7.0", dir, { base: srv.base, name: NAME });
    assertEquals(file, join(dir, NAME));
    assertEquals(Deno.readFileSync(file), BIN);
    if (Deno.build.os !== "windows") assert((Deno.statSync(file).mode! & 0o111) !== 0, "executable");
  } finally {
    await srv.close();
  }
});

Deno.test("download: a checksum mismatch or a missing line refuses, and leaves no file", async () => {
  for (const sums of [`${"0".repeat(64)}  ${NAME}\n`, `${await sha256(BIN)}  other-file\n`]) {
    const srv = releaseServer({
      [`/download/v1.7.0/${NAME}`]: BIN,
      "/download/v1.7.0/SHA256SUMS.txt": sums,
    });
    try {
      const dir = tempDir();
      await assertRejects(() => downloadRelease("1.7.0", dir, { base: srv.base, name: NAME }));
      assertEquals([...Deno.readDirSync(dir)].length, 0);
    } finally {
      await srv.close();
    }
  }
});

Deno.test("download: an HTTP error refuses", async () => {
  const srv = releaseServer({});
  try {
    await assertRejects(() => downloadRelease("1.7.0", tempDir(), { base: srv.base, name: NAME }));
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
    if (path.endsWith("SHA256SUMS.txt")) return new Response(`${await sha256(BIN)}  ${NAME}\n`);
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
    const file = await downloadRelease("1.7.0", tempDir(), { base: steady.base, name: NAME, stallMs: 400 });
    assertEquals(Deno.readFileSync(file), BIN);
  } finally {
    await steady.close();
  }
  const stalled = slowServer(0, true);
  try {
    const dir = tempDir();
    await assertRejects(
      () => downloadRelease("1.7.0", dir, { base: stalled.base, name: NAME, stallMs: 150 }),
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
