import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "node:path";
import {
  checkDue,
  checkNow,
  lookUpLatest,
  newerVersion,
  offerUpdate,
  parseVersionOutput,
  readUpdateCache,
  saveUpdateCheck,
  tagFromLocation,
} from "../src/update.ts";
import { tempDir } from "./helpers.ts";

Deno.test("update: the newest release is read from where releases/latest redirects", () => {
  assertEquals(tagFromLocation("https://github.com/iFredOS/cc-starship/releases/tag/v1.0.2"), "1.0.2");
  assertEquals(tagFromLocation(null), null);
  assertEquals(
    tagFromLocation("https://github.com/login?return_to=x"),
    null,
    "a private repo: no release to see",
  );
});

Deno.test("update: only a newer version counts", () => {
  assertEquals(newerVersion({ checked: 0, latest: "1.0.2" }, "1.0.1"), "1.0.2");
  assertEquals(newerVersion({ checked: 0, latest: "1.0.1" }, "1.0.1"), null);
  assertEquals(newerVersion({ checked: 0, latest: "0.9.0" }, "1.0.1"), null);
  assertEquals(newerVersion({ checked: 0, latest: null }, "1.0.1"), null);
  assertEquals(newerVersion(null, "1.0.1"), null);
});

Deno.test("update: checked at most once a day", () => {
  const now = Date.parse("2026-10-26T12:00:00Z");
  const hour = 3600_000;
  assert(checkDue(null, now));
  assert(!checkDue({ checked: now - 23 * hour, latest: null }, now));
  assert(checkDue({ checked: now - 25 * hour, latest: null }, now));
  assert(
    checkDue({ checked: now + hour, latest: null }, now),
    "a clock set back doesn't stop checks for good",
  );
});

Deno.test("update: the answer is saved; a check that couldn't reach GitHub keeps the last one", () => {
  const file = join(tempDir(), "update.json");
  saveUpdateCheck(file, "1.0.2", 1000);
  assertEquals(readUpdateCache(file), { checked: 1000, latest: "1.0.2" });
  saveUpdateCheck(file, undefined, 2000); // offline: nothing learned
  assertEquals(readUpdateCache(file), { checked: 2000, latest: "1.0.2" });
  saveUpdateCheck(file, null, 3000); // reached GitHub: no release to see
  assertEquals(readUpdateCache(file), { checked: 3000, latest: null });
  Deno.writeTextFileSync(file, "not json");
  assertEquals(readUpdateCache(file), null);
});

Deno.test("update: a downloaded copy newer than the installed one offers to update it", () => {
  assertEquals(offerUpdate("1.0.2", "1.0.1"), true);
  assertEquals(offerUpdate("1.0.1", "1.0.1"), false);
  assertEquals(offerUpdate("1.0.0", "1.0.1"), false, "never a downgrade");
  assertEquals(offerUpdate("1.0.2", null), false, "installed version unknown");
});

Deno.test("update: an installed copy's version is read from old and new --version output", () => {
  assertEquals(parseVersionOutput("1.1.0\n"), "1.1.0", "1.0–1.2 printed the bare version");
  assertEquals(
    parseVersionOutput("cc-starship 1.3.0 (176 · fae1f44) release · macOS 27.3 arm64\n"),
    "1.3.0",
  );
  assertEquals(parseVersionOutput("starship 1.27.0\n"), null, "another program");
  assertEquals(parseVersionOutput(""), null);
});

Deno.test("latest release: a redirect names it, a 404 says none, anything else counts as unreachable (review C)", async () => {
  const answers: Record<string, Response> = {
    "/a/latest": new Response(null, { status: 302, headers: { location: "/a/releases/tag/v1.8.0" } }),
    "/b/latest": new Response("not found", { status: 404 }),
    "/c/latest": new Response("rate limited", { status: 429 }),
    "/d/latest": new Response("down", { status: 503 }),
    "/e/latest": new Response("<html>hotel wifi login</html>", { status: 200 }),
    "/f/latest": new Response(null, { status: 302, headers: { location: "http://wifi.example/login" } }),
    "/g/latest": new Response(null, { status: 302, headers: { location: "/g/releases" } }),
  };
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (req) => {
    return answers[new URL(req.url).pathname] ?? new Response("?", { status: 500 });
  });
  const at = (p: string) => `http://127.0.0.1:${server.addr.port}/${p}`;
  try {
    assertEquals(await lookUpLatest(at("a")), "1.8.0");
    assertEquals(await lookUpLatest(at("b")), null);
    assertEquals(await lookUpLatest(at("g")), null, "no release: GitHub shows the list");
    for (const p of ["c", "d", "e", "f"]) assertEquals(await lookUpLatest(at(p)), undefined, p);
  } finally {
    await server.shutdown();
  }
});

Deno.test("update: asked for by hand, it looks at GitHub right away and says what it found", async () => {
  const file = join(tempDir(), "update.json");
  const found = (latest: string | null | undefined) => checkNow(file, "1.7.1", () => Promise.resolve(latest));
  assertEquals(await found("1.8.0"), { newer: "1.8.0", message: "" });
  assertEquals(readUpdateCache(file)?.latest, "1.8.0", "saved, so the status bar shows it too");
  assertEquals((await found("1.7.1")).newer, null);
  assertStringIncludes((await found("1.7.1")).message, "1.7.1 is the newest");
  assertStringIncludes((await found("1.6.0")).message, "1.7.1 is the newest");
  assertStringIncludes((await found(null)).message, "GitHub shows no release");
});

Deno.test("update: GitHub out of reach is said; a newer version already known can still be installed", async () => {
  const file = join(tempDir(), "update.json");
  const offline = () => checkNow(file, "1.7.1", () => Promise.resolve(undefined));
  assertEquals((await offline()).newer, null);
  assertStringIncludes((await offline()).message, "Couldn't reach GitHub");
  saveUpdateCheck(file, "1.8.0");
  assertEquals((await offline()).newer, "1.8.0");
});

Deno.test("update: an answer that can't be saved is still given", async () => {
  const blocker = join(tempDir(), "file");
  Deno.writeTextFileSync(blocker, "");
  const file = join(blocker, "update.json"); // its folder is a file: writing fails
  assertEquals((await checkNow(file, "1.7.1", () => Promise.resolve("1.8.0"))).newer, "1.8.0");
  assertStringIncludes((await checkNow(file, "1.7.1", () => Promise.resolve("1.7.1"))).message, "newest");
});
