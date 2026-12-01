// Match event + roster index: parsed analysis log with player lookups.
//
// Shared infrastructure, not a feature: hover labels, the corridor-chip
// tooltips and the 3D theatre's event feed, minimap dots, network and
// momentum strip all read from it. (The old 12-zone dribble model, its panel
// and its overlay were removed; the live dribble-gap triangle in
// dribbleZone.js needs no index.) DOM-free so it unit-tests from Node.
//
// Input rows come from `analysis_log.rs` (field order fixed):
//   event: [type, display_secs, match_secs, period, team, player_id,
//           player_name, x, y, end_x|null, end_y|null, outcome]
//   roster: [player_id, name, shirt, position_category]

// Field indexes into an event row.
const EV = Object.freeze({
  TY: 0, T: 1, MT: 2, PERIOD: 3, TEAM: 4, PID: 5,
  NAME: 6, X: 7, Y: 8, EX: 9, EY: 10, OUT: 11,
});

/** Match clock as mm:ss from a display-seconds value. */
export function formatClock(secs) {
  const t = Math.max(0, Math.floor(secs));
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

/**
 * Build the whole-match index. Returns read-only views derived from the
 * static log, so results never depend on playback position (seek-safe).
 */
export function createMatchIndex(raw) {
  if (!raw || raw.v !== 1 || !Array.isArray(raw.events)) {
    throw new Error('Unsupported analysis log (expected schema v1)');
  }

  // Chronological order; the engine already sorts, this keeps the UI honest
  // if a future feed does not.
  const sorted = raw.events
    .map((row, i) => ({ row, i }))
    .sort((a, b) => a.row[EV.MT] - b.row[EV.MT] || a.i - b.i);

  const events = sorted.map(({ row, i }) => ({
    i,
    ty: row[EV.TY],
    t: row[EV.T],
    mt: row[EV.MT],
    period: row[EV.PERIOD],
    team: row[EV.TEAM],
    pid: row[EV.PID],
    name: row[EV.NAME],
    x: row[EV.X],
    y: row[EV.Y],
    ex: row[EV.EX],
    ey: row[EV.EY],
    ok: row[EV.OUT] === 1,
  }));

  // Feed rows: [pid, name, shirt, position_category]. The feed only names a
  // player once he appears in a named event, so bench players can arrive
  // anonymous. Label them by shirt — never leak the raw feed id (a 25-char
  // hash) into the UI.
  const roster = [0, 1].map((team) =>
    (raw.roster?.[team] ?? []).map((r) => {
      const name = String(r[1] ?? '').trim();
      const shirt = Number(r[2]) || 0;
      return {
        pid: r[0],
        name,
        shirt,
        pos: Number(r[3]) || 0,
        team,
        label: name || (shirt ? `Player ${shirt}` : 'Unnamed player'),
      };
    }),
  );

  const rosterByPid = new Map();
  for (const side of roster) for (const p of side) rosterByPid.set(p.pid, p);

  function rosterFor(team) {
    return roster[team] ?? [];
  }

  return {
    events,
    roster,
    rosterByPid,
    rosterFor,
    /** Player entry for a (team, shirt) render-buffer pair. */
    playerByKey(team, shirt) {
      return roster[team]?.find((p) => p.shirt === shirt) ?? null;
    },
    playerById(pid) {
      return rosterByPid.get(pid) ?? null;
    },
  };
}
