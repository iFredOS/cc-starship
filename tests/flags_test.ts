import { assertEquals } from "@std/assert";
import { join } from "node:path";
import { budgetFlagLines, projectFolder } from "../src/flags.ts";
import { tempDir } from "./helpers.ts";

const ID = "de565990-eb23-424e-bed3-3cb528e6cfee";
const NOW = Date.parse("2026-12-07T22:00:00Z");
const iso = (secondsFromNow: number) => new Date(NOW + secondsFromNow * 1000).toISOString();
const CWD = "/Users/someone/Developer/Agent Hub";

const flag = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
  id,
  severity: "red",
  text,
  updated_at: iso(-60),
  expires_at: iso(900),
  ...extra,
});

/** A hub folder with a fresh heartbeat (or one `scanAge` seconds old). */
function hub(scanAge = 30) {
  const dir = tempDir();
  Deno.mkdirSync(join(dir, "sessions"));
  Deno.mkdirSync(join(dir, "projects"));
  Deno.writeTextFileSync(
    join(dir, "scan.json"),
    JSON.stringify({ v: 1, last_scan_at: iso(-scanAge), update_every_s: 300 }),
  );
  return dir;
}
const writeSession = (dir: string, flags: unknown) =>
  Deno.writeTextFileSync(
    join(dir, "sessions", `${ID}.json`),
    JSON.stringify({ v: 1, session_id: ID, billing: "plan", points: 1, usd: 23, flags }),
  );
const writeProject = (dir: string, flags: unknown) =>
  Deno.writeTextFileSync(
    join(dir, "projects", `${projectFolder(CWD)}.json`),
    JSON.stringify({ v: 1, flags }),
  );

function run(
  dir: string | undefined,
  told = join(tempDir(), "told.json"),
  sessionId: string | undefined = ID,
) {
  return { lines: budgetFlagLines({ dir, sessionId, cwd: CWD, toldFile: told, now: NOW }), told };
}

Deno.test("project folder: Claude Code's transcript folder name for a cwd", () => {
  assertEquals(projectFolder("/Users/ifredos/Developer/Agent Hub"), "-Users-ifredos-Developer-Agent-Hub");
  assertEquals(projectFolder("C:\\Users\\x\\my_app.v2"), "C--Users-x-my-app-v2");
});

Deno.test("no hub folder or no flags: nothing", () => {
  assertEquals(run(undefined).lines, []);
  assertEquals(run(join(tempDir(), "missing")).lines, []);
  const dir = hub();
  writeSession(dir, []);
  assertEquals(run(dir).lines, []);
});

Deno.test("an open red flag in the session file becomes one line, once per level", () => {
  const dir = hub();
  writeSession(dir, [flag("rate:review", "review running 2.4× its usual rate, 3.1 of 5 points today")]);
  const first = run(dir);
  assertEquals(first.lines, ["⚑ budget: review running 2.4× its usual rate, 3.1 of 5 points today"]);
  // Same level, fresher numbers: already told.
  writeSession(dir, [flag("rate:review", "review running 2.6× its usual rate, 3.4 of 5 points today")]);
  assertEquals(run(dir, first.told).lines, []);
  // Worse level: updated_at moves, told again.
  writeSession(dir, [flag("rate:review", "review stopped: 5.0 of 5 points today", { updated_at: iso(-1) })]);
  assertEquals(run(dir, first.told).lines, ["⚑ budget: review stopped: 5.0 of 5 points today"]);
});

Deno.test("each session keeps its own told list", () => {
  const dir = hub();
  writeSession(dir, [flag("day:navi-city", "navi-city at 82% of today's points")]);
  run(dir, join(tempDir(), "a.json"));
  assertEquals(run(dir, join(tempDir(), "b.json")).lines.length, 1);
});

Deno.test("no session file yet: the project's file", () => {
  const dir = hub();
  writeProject(dir, [flag("day:agent-hub", "agent-hub at 91% of today's points")]);
  assertEquals(run(dir).lines, ["⚑ budget: agent-hub at 91% of today's points"]);
});

Deno.test("the session file wins over the project file when it exists", () => {
  const dir = hub();
  writeSession(dir, []);
  writeProject(dir, [flag("day:agent-hub", "stale project view")]);
  assertEquals(run(dir).lines, []);
});

Deno.test("expired flags, a late hub scan, other severities: nothing", () => {
  const dir = hub();
  writeSession(dir, [flag("a", "expired", { expires_at: iso(-1) })]);
  assertEquals(run(dir).lines, []);
  writeSession(dir, [flag("b", "amber", { severity: "amber" })]);
  assertEquals(run(dir).lines, []);
  const late = hub(901);
  writeSession(late, [flag("c", "late hub")]);
  assertEquals(run(late).lines, []);
});

Deno.test("text is one line of at most 200 characters, and at most 3 flags", () => {
  const dir = hub();
  writeSession(dir, [
    flag("a", "line one\nline two\u0007\u001b[31m red"),
    flag("b", "x".repeat(300)),
    flag("c", "third"),
    flag("d", "fourth"),
  ]);
  const lines = run(dir).lines;
  assertEquals(lines.length, 3);
  assertEquals(lines[0], "⚑ budget: line one line two [31m red");
  assertEquals(lines[1], `⚑ budget: ${"x".repeat(199)}…`);
});

Deno.test("malformed entries are skipped, the rest still count", () => {
  const dir = hub();
  writeSession(dir, [null, { id: 3 }, flag("ok", "fine"), "text"]);
  assertEquals(run(dir).lines, ["⚑ budget: fine"]);
  writeSession(dir, "not an array");
  assertEquals(run(dir, join(tempDir(), "t.json")).lines, []);
});

Deno.test("a session id that isn't a UUID: only the project file is read", () => {
  const dir = hub();
  writeProject(dir, [flag("p", "project flag")]);
  assertEquals(run(dir, join(tempDir(), "t.json"), "../../etc/x").lines, ["⚑ budget: project flag"]);
});

Deno.test("flag text: invisible and bidi characters are taken out (review 1.7.0, #10)", () => {
  const dir = hub();
  // a right-to-left override, a zero-width space, Unicode tag characters, a C1 control
  const hidden = (...cps: number[]) => String.fromCodePoint(...cps);
  writeSession(dir, [
    flag(
      "a",
      `over${hidden(0x202e)}budget${hidden(0x200b)} now${hidden(0xe0041, 0xe0042, 0xfe0f, 0xe0100)}${
        hidden(0x85)
      }!`,
    ),
  ]);
  assertEquals(run(dir).lines, ["⚑ budget: overbudget now !"]);
});
