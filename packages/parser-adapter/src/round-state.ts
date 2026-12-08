import type { ObservedRoundBoundaries } from '@who-ruined/match-domain';
import { z } from 'zod';
import { asBoolean, asInteger, asText } from './decoding.js';
import { toRows, type DemoParserPort, type UnknownRow } from './native-adapter.js';

export const boundaryEventNames = ['round_prestart', 'round_poststart', 'round_start', 'round_freeze_end', 'round_end', 'round_officially_ended', 'cs_win_panel_match'];
const boundaryEvents = new Set(boundaryEventNames);
const phaseProps = ['is_warmup_period', 'is_freeze_period', 'is_match_started', 'total_rounds_played', 'round_win_status'];
const stride = 128;
const maxScanTick = 512_000;
const maxFineTicks = 27_000;
const integer = z.number().int().nonnegative();
export const observedRoundBoundariesSchema = z.array(z.object({
  ordinal: integer.min(1), startTick: integer.nullable(), freezeEndTick: integer, liveEndTick: integer,
  winnerSideNumber: z.union([z.literal(2), z.literal(3)]),
}).strict().refine(row => (row.startTick === null || row.startTick <= row.freezeEndTick) && row.freezeEndTick < row.liveEndTick)).max(128);

type GameState = { tick: number; warmup: boolean; freeze: boolean; started: boolean; completed: number; winner: number };

function samples(rows: readonly UnknownRow[]): GameState[] {
  const values = new Map<number, GameState | null>();
  for (const row of rows) {
    const tick = asInteger(row, ['tick']);
    if (tick === null || tick < 0 || values.get(tick) === null) continue;
    const warmup = asBoolean(row, ['is_warmup_period']);
    const freeze = asBoolean(row, ['is_freeze_period']);
    const started = asBoolean(row, ['is_match_started']);
    const completed = asInteger(row, ['total_rounds_played']);
    const winner = asInteger(row, ['round_win_status']);
    const last = values.get(tick);
    if (warmup === null || freeze === null || started === null || completed === null || completed < 0 || winner === null
      || (last && (last.warmup !== warmup || last.freeze !== freeze || last.started !== started || last.completed !== completed || last.winner !== winner))) {
      values.set(tick, null);
    } else {
      values.set(tick, { tick, warmup, freeze, started, completed, winner });
    }
  }
  return [...values.values()].filter((row): row is GameState => row !== null).sort((a, b) => a.tick - b.tick);
}

export function needsRoundState(events: readonly UnknownRow[]): boolean {
  const ticks = new Map<string, Set<number>>();
  for (const event of events) {
    const kind = asText(event, ['event_name', 'event', 'name']);
    if (!kind || !boundaryEvents.has(kind)) continue;
    const tick = asInteger(event, ['tick']);
    if (tick === null) continue;
    const group = ticks.get(kind) ?? new Set<number>();
    group.add(tick);
    ticks.set(kind, group);
  }
  const freezes = [...ticks.get('round_freeze_end') ?? []].sort((a, b) => a - b);
  const starts = [...ticks.get('round_prestart') ?? [], ...ticks.get('round_start') ?? [], ...ticks.get('round_poststart') ?? []];
  const ends = [...ticks.get('round_officially_ended') ?? []];
  const legacy = [...ticks.get('round_end') ?? []];
  const matchEnds = [...ticks.get('cs_win_panel_match') ?? []];
  if (!freezes.length) return events.length > 0;
  return freezes.some((tick, index) => {
    const next = freezes[index + 1] ?? Infinity;
    const prior = freezes[index - 1] ?? -1;
    const window = (candidate: number) => candidate >= tick && candidate < next;
    const preferred = (ends.length ? ends : legacy).filter(window);
    if (!preferred.length && !(next === Infinity && matchEnds.some(window))) return true;
    if (preferred.length > 1 || legacy.filter(window).length > 1) return true;
    return !starts.some(start => start > prior && start <= tick);
  });
}

function recoverAdjacentTransitions(states: readonly GameState[], finalWinner: GameState | undefined): ObservedRoundBoundaries[] {
  const found = new Map<number, ObservedRoundBoundaries | null>();
  let start: { tick: number; completed: number } | null = null;
  let live: { tick: number; completed: number; start: number | null } | null = null;
  for (let index = 1; index < states.length; index += 1) {
    const before = states[index - 1]!;
    const after = states[index]!;
    if (after.completed < before.completed || after.warmup) {
      start = null;
      live = null;
      continue;
    }
    if (after.tick !== before.tick + 1) continue;
    if (!before.freeze && after.freeze && after.winner === 0) {
      start = { tick: after.tick, completed: after.completed };
    }
    if (before.freeze && !before.warmup && !after.freeze && after.started && after.winner === 0 && after.completed === before.completed) {
      live = { tick: after.tick, completed: after.completed, start: start?.completed === after.completed ? start.tick : null };
    }
    if (after.completed === before.completed + 1 && before.started && !before.freeze && !before.warmup && before.winner === 0
      && (after.started || finalWinner?.tick === after.tick) && (after.winner === 2 || after.winner === 3)
      && live?.completed === before.completed && live.tick < after.tick) {
      const row: ObservedRoundBoundaries = { ordinal: after.completed, startTick: live.start, freezeEndTick: live.tick,
        liveEndTick: after.tick, winnerSideNumber: after.winner };
      found.set(row.ordinal, found.has(row.ordinal) ? null : row);
      live = null;
    }
    if (!after.started) live = null;
  }
  return [...found.values()].filter((row): row is ObservedRoundBoundaries => row !== null);
}

/** Two bounded passes, refining only detected state changes down to adjacent ticks. */
export function readObservedRoundBoundaries(path: string, parser: DemoParserPort, events: readonly UnknownRow[]): ObservedRoundBoundaries[] {
  if (!needsRoundState(events)) return [];
  let last = 0;
  const matchEnds = new Set<number>();
  for (const event of events) {
    const tick = asInteger(event, ['tick']);
    if (tick === null) continue;
    last = Math.max(last, tick);
    if (asText(event, ['event_name', 'event', 'name']) === 'cs_win_panel_match') matchEnds.add(tick);
  }
  if (last < 1 || last > maxScanTick) return [];
  const coarseTicks = new Set(Array.from({ length: Math.floor(last / stride) + 1 }, (_, index) => index * stride));
  coarseTicks.add(last);
  for (const tick of matchEnds) coarseTicks.add(tick);
  const coarse = samples(toRows(parser.parseTicks(path, phaseProps, [...coarseTicks].sort((a, b) => a - b))));
  const fine = new Set<number>();
  for (let index = 1; index < coarse.length; index += 1) {
    const before = coarse[index - 1]!;
    const after = coarse[index]!;
    if (after.tick - before.tick > stride || (before.completed === after.completed && before.freeze === after.freeze
      && before.winner === after.winner && before.warmup === after.warmup && before.started === after.started)) continue;
    for (let tick = before.tick; tick <= after.tick; tick += 1) fine.add(tick);
    if (fine.size > maxFineTicks) return [];
  }
  if (!fine.size) return [];
  const exact = samples(toRows(parser.parseTicks(path, phaseProps, [...fine])));
  // GOTV can emit the match panel after the score has already settled. Require the
  // same completed match state through the panel, including all intervening samples.
  let finalPanel = coarse.length - 1;
  while (finalPanel >= 0 && !matchEnds.has(coarse[finalPanel]!.tick)) finalPanel -= 1;
  const panel = coarse[finalPanel];
  const completedState = (row: GameState) => panel && !row.started && !row.warmup
    && row.freeze && row.completed === panel.completed && row.winner === panel.winner;
  let finalWinner: GameState | undefined;
  if (panel && completedState(panel)) {
    let first = finalPanel;
    while (first > 0 && coarse[first]!.tick - coarse[first - 1]!.tick <= stride && completedState(coarse[first - 1]!)) first -= 1;
    const coarseEntry = coarse[first]!;
    const exactEntry = exact.find(row => completedState(row) && row.tick <= coarseEntry.tick && row.tick > (coarse[first - 1]?.tick ?? coarseEntry.tick));
    if (exactEntry && exact.filter(row => row.tick >= exactEntry.tick && row.tick <= panel.tick).every(completedState)) finalWinner = exactEntry;
  }
  return recoverAdjacentTransitions(exact, finalWinner);
}
