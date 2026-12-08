import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "node:path";
import { assetName, downloadRelease, replaceBinary } from "../src/selfupdate.ts";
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
