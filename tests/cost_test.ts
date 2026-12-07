import { assertEquals } from "@std/assert";
import { join } from "node:path";
import { costLabel } from "../src/cost.ts";
import { tempDir } from "./helpers.ts";

const ID = "de565990-eb23-424e-bed3-3cb528e6cfee";
const NOW = Date.parse("2026-12-07T16:00:00Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

/** A hub folder with a scan heartbeat `scanAge` seconds old and, if given, this session's file. */
function hub(scanAge: number | null, session?: Record<string, unknown>): string {
  const dir = tempDir();
  if (scanAge !== null) {
    Deno.writeTextFileSync(
      join(dir, "scan.json"),
      JSON.stringify({ v: 1, last_scan_at: ago(scanAge), update_every_s: 60 }),
    );
  }
  if (session) {
    Deno.mkdirSync(join(dir, "sessions"));
    Deno.writeTextFileSync(join(dir, "sessions", `${ID}.json`), JSON.stringify(session));
  }
  return dir;
}
const file = (points: number | null, extra: Record<string, unknown> = {}) => ({
  v: 1,
  session_id: ID,
  billing: "plan",
  points,
  usd: 458.4,
  ...extra,
});

Deno.test("no hub folder: Claude Code's figure, unlabeled as before", () => {
  assertEquals(costLabel(737.88, ID, join(tempDir(), "missing"), NOW), "$737.88");
});

Deno.test("no folder given: Claude Code's figure", () => {
  assertEquals(costLabel(1.234, ID, undefined, NOW), "$1.23");
});

Deno.test("plan session, fresh scan: points of the weekly limit", () => {
  assertEquals(costLabel(737.88, ID, hub(30, file(4.234)), NOW), "≈4.2 pts");
});

Deno.test("plan session, scan older than 3 × update_every_s: at least", () => {
  assertEquals(costLabel(737.88, ID, hub(181, file(4.234)), NOW), "≥4.2 pts");
});

Deno.test("plan session, no heartbeat: at least", () => {
  assertEquals(costLabel(737.88, ID, hub(null, file(4.234)), NOW), "≥4.2 pts");
});

Deno.test("small sessions keep a readable figure: 2 decimals below 1 point, <0.01 below that", () => {
  assertEquals(costLabel(1, ID, hub(30, file(0.2868)), NOW), "≈0.29 pts");
  assertEquals(costLabel(1, ID, hub(30, file(0.0007)), NOW), "<0.01 pts");
  assertEquals(costLabel(1, ID, hub(500, file(0.0007)), NOW), "<0.01 pts");
  assertEquals(costLabel(1, ID, hub(30, file(20.1039)), NOW), "≈20.1 pts");
});

Deno.test("API-key session: dollars of API credits", () => {
  const s = file(null, { billing: "api" });
  assertEquals(costLabel(737.88, ID, hub(30, s), NOW), "$458.40 API credits");
  assertEquals(costLabel(737.88, ID, hub(500, s), NOW), "≥$458.40 API credits");
});

Deno.test("hub present, session not priced yet: Claude Code's figure, labeled", () => {
  assertEquals(costLabel(737.88, ID, hub(30), NOW), "Claude Code $737.88");
});

Deno.test("unknown version, bad points or other session: Claude Code's figure, labeled", () => {
  for (
    const s of [
      file(4.2, { v: 2 }),
      file(Number.NaN),
      { v: 1, session_id: ID, points: "4.2" },
      file(4.2, { session_id: "other" }),
      file(null),
      file(null, { billing: "api", usd: null }),
      file(4.2, { billing: "other" }),
    ]
  ) assertEquals(costLabel(1, ID, hub(30, s), NOW), "Claude Code $1.00", JSON.stringify(s));
});

Deno.test("unreadable session file: Claude Code's figure, labeled", () => {
  const dir = hub(30);
  Deno.mkdirSync(join(dir, "sessions"));
  Deno.writeTextFileSync(join(dir, "sessions", `${ID}.json`), "{not json");
  assertEquals(costLabel(1, ID, dir, NOW), "Claude Code $1.00");
});

Deno.test("session id that isn't a UUID never becomes a path", () => {
  const dir = hub(30, file(4.2));
  Deno.writeTextFileSync(join(dir, "evil.json"), JSON.stringify(file(1)));
  assertEquals(costLabel(2, "../evil", dir, NOW), "Claude Code $2.00");
  assertEquals(costLabel(2, undefined, dir, NOW), "Claude Code $2.00");
});
