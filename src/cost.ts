// The session's cost on line 3. Claude Code's own figure (cost.total_cost_usd) uses its built-in
// rates and is neither plan usage nor what an API key pays. A local budget hub can price the
// transcript instead (points of the weekly limit on a plan, dollars of API credits on an API key) and
// leave it in <dir>/sessions/<session_id>.json, with a scan heartbeat in <dir>/scan.json.
import { join } from "node:path";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readJson(file: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Deno.readTextFileSync(file));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function exists(dir: string): boolean {
  try {
    return Deno.statSync(dir).isDirectory;
  } catch {
    return false;
  }
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Points of the weekly limit: most sessions are well under one, so those keep two decimals. */
function formatPoints(points: number, fresh: boolean): string {
  if (points < 0.01) return "<0.01 pts";
  return `${fresh ? "≈" : "≥"}${points.toFixed(points < 1 ? 2 : 1)} pts`;
}

/**
 * The hub's figure for this session: points of the weekly limit for a plan session, dollars of
 * API credits for an API-key one; ≥ when the hub's scan is late. Null when it has none we trust.
 */
function hubFigure(dir: string, sessionId: string | undefined, now: number): string | null {
  if (!sessionId || !UUID.test(sessionId)) return null;
  const s = readJson(join(dir, "sessions", `${sessionId}.json`));
  if (!s || s.v !== 1 || s.session_id !== sessionId) return null;
  const fresh = hubFresh(dir, now);
  if (s.billing === "plan" && finite(s.points)) return formatPoints(s.points, fresh);
  if (s.billing === "api" && finite(s.usd)) return `${fresh ? "" : "≥"}$${s.usd.toFixed(2)} API credits`;
  return null;
}

/** False when the hub's last scan is missing or older than three scan periods. */
export function hubFresh(dir: string, now: number): boolean {
  const scan = readJson(join(dir, "scan.json"));
  if (!scan || scan.v !== 1) return false;
  const at = Date.parse(String(scan.last_scan_at));
  const every = Number(scan.update_every_s);
  return Number.isFinite(at) && every > 0 && now - at <= 3 * every * 1000;
}

/**
 * The text between line 3's parentheses: "≈4.2 pts" on a plan, "$458.40 API credits" on an API
 * key, "Claude Code $737.88" when the hub runs but hasn't priced this session, and Claude Code's
 * figure unlabeled, as before, where there's no hub.
 */
export function costLabel(
  claudeUsd: number,
  sessionId: string | undefined,
  dir: string | undefined,
  now: number,
) {
  const claude = `$${claudeUsd.toFixed(2)}`;
  if (!dir || !exists(dir)) return claude;
  return hubFigure(dir, sessionId, now) ?? `Claude Code ${claude}`;
}
