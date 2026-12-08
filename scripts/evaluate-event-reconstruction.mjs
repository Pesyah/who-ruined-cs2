import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadNativeParser, toRows } from '../packages/parser-adapter/dist/index.js';

const steamId = /^7656119\d{10}$/u;
const candidateLags = [0, 1, 2];
const finiteCounter = value => Number.isSafeInteger(value) && value >= 0;
const weaponName = name => name.replace(/^weapon_/u, '');
const exactIncrement = (before, after) => finiteCounter(before) && finiteCounter(after) && after - before === 1;

function groupByTick(rows) {
  const grouped = new Map();
  for (const row of rows) {
    const bucket = grouped.get(row.tick) ?? [];
    bucket.push(row);
    grouped.set(row.tick, bucket);
  }
  return grouped;
}

function playerAt(rowsByTick, tick, playerId) {
  const matches = (rowsByTick.get(tick) ?? []).filter(row => row.steamid === playerId);
  return matches.length === 1 ? matches[0] : undefined;
}

function readEvidence(parser, path) {
  const events = toRows(parser.parseEvents(path, ['player_death', 'player_hurt', 'weapon_fire', 'fire_bullets']));
  const deaths = events.filter(row => row.event_name === 'player_death' && steamId.test(row.user_steamid ?? '') && row.tick > 0);
  const ticks = [...new Set(deaths.flatMap(row => [row.tick - 1, ...candidateLags.map(lag => row.tick + lag)]))].sort((a, b) => a - b);
  return {
    // Keep the labels outside the inference input, including other deaths.
    labels: deaths.map(row => row.attacker_steamid ?? null),
    deaths: deaths.map(row => ({ tick: row.tick, victim: row.user_steamid, weapon: row.weapon })),
    hits: groupByTick(events.filter(row => row.event_name === 'player_hurt')),
    shots: groupByTick(events.filter(row => row.event_name === 'weapon_fire')),
    bullets: groupByTick(events.filter(row => row.event_name === 'fire_bullets')),
    samples: groupByTick(toRows(parser.parseTicks(path, [
      'kills_total', 'deaths_total', 'is_alive', 'team_num', 'active_weapon', 'active_weapon_ammo', 'item_def_idx',
    ], ticks))),
  };
}

function weaponDefinitions(training) {
  const definitions = new Map();
  for (const [tick, messages] of training.bullets) {
    for (const row of messages) {
      if (!Number.isSafeInteger(row.item_def_index) || row.item_def_index <= 0) continue;
      const weapons = new Set((training.shots.get(tick) ?? []).filter(shot =>
        shot.user_steamid === row.user_steamid && typeof shot.weapon === 'string').map(shot => weaponName(shot.weapon)));
      if (weapons.size !== 1) continue;
      const observed = definitions.get(row.item_def_index) ?? new Set();
      for (const weapon of weapons) observed.add(weapon);
      definitions.set(row.item_def_index, observed);
    }
  }
  return definitions;
}

function possibleAssignments(options, capacity) {
  if (options.length > 6 || options.some(candidates => !candidates.length)) return [];
  const assignments = [];
  const choices = [];
  let visits = 0;
  const search = index => {
    if (++visits > 4096) return;
    if (index === options.length) {
      assignments.push([...choices]);
      return;
    }
    for (const id of options[index]) {
      const remaining = capacity.get(id);
      if (!(remaining > 0)) continue;
      capacity.set(id, remaining - 1);
      choices.push(id);
      search(index + 1);
      choices.pop();
      capacity.set(id, remaining);
    }
  };
  search(0);
  return visits > 4096 ? [] : assignments;
}

function inferJointlyMasked({ deaths, shots, bullets, samples }, definitions) {
  // Do not pass hurt/bullet-damage participants, or any of their labels, into this solver.
  const outcomes = new Map();
  for (const [tick, group] of groupByTick(deaths)) {
    const capacity = new Map();
    const options = group.map(death => {
      const before = playerAt(samples, tick - 1, death.victim);
      const after = playerAt(samples, tick, death.victim);
      if (before?.is_alive !== true || after?.is_alive !== false || ![2, 3].includes(before.team_num)
        || !exactIncrement(before.deaths_total, after.deaths_total) || typeof death.weapon !== 'string') return [];
      const weapon = weaponName(death.weapon);
      const ids = new Set();
      for (const row of samples.get(tick - 1) ?? []) {
        const id = row.steamid;
        if (id === death.victim || !steamId.test(id ?? '')) continue;
        const left = playerAt(samples, tick - 1, id);
        const right = playerAt(samples, tick, id);
        if (left?.is_alive !== true || ![2, 3].includes(left.team_num) || left.team_num === before.team_num
          || right?.team_num !== left.team_num || !finiteCounter(left.kills_total) || !finiteCounter(right.kills_total)
          || right.kills_total <= left.kills_total) continue;
        const supportsWeapon = (bullets.get(tick) ?? []).some(message => message.user_steamid === id
          && definitions.get(message.item_def_index)?.has(weapon));
        const compatibleShot = (shots.get(tick) ?? []).some(shot => shot.user_steamid === id
          && typeof shot.weapon === 'string' && weaponName(shot.weapon) === weapon);
        const compatibleClip = left.active_weapon > 0 && right.active_weapon === left.active_weapon
          && finiteCounter(left.active_weapon_ammo) && finiteCounter(right.active_weapon_ammo)
          && right.active_weapon_ammo < left.active_weapon_ammo && definitions.get(left.item_def_idx)?.has(weapon);
        if (supportsWeapon || compatibleShot || compatibleClip) {
          ids.add(id);
          capacity.set(id, right.kills_total - left.kills_total);
        }
      }
      return [...ids];
    });
    const solutions = possibleAssignments(options, capacity);
    for (const [index, death] of group.entries()) {
      const hypotheses = [...new Set(solutions.map(solution => solution[index]))];
      outcomes.set(death, {
        status: hypotheses.length === 1 ? 'ESTIMATED' : 'UNAVAILABLE',
        hypotheses, ambiguous: hypotheses.length > 1 || (hypotheses.length === 0 && options[index].length > 1),
      });
    }
  }
  return outcomes;
}

function evaluateJointlyMasked({ labels, deaths, shots, bullets, samples }, definitions) {
  const outcomes = inferJointlyMasked({ deaths, shots, bullets, samples }, definitions);
  const result = { masked: labels.length, matched: 0, wrong: 0, abstained: 0, ambiguous: 0, expectedAbstentions: 0, example: null };
  deaths.forEach((death, index) => {
    const outcome = outcomes.get(death);
    if (outcome.status === 'ESTIMATED') {
      const correct = outcome.hypotheses[0] === labels[index];
      result[correct ? 'matched' : 'wrong']++;
      result.example ??= { tick: death.tick, weapon: death.weapon, correct };
    } else {
      result.abstained++;
      if (outcome.ambiguous) result.ambiguous++;
      if (!steamId.test(labels[index] ?? '') || labels[index] === death.victim) result.expectedAbstentions++;
    }
  });
  return result;
}

function trainLag(training) {
  const counts = candidateLags.map(lag => training.deaths.reduce((count, death, index) => {
    const attacker = training.labels[index];
    return count + Number(steamId.test(attacker ?? '') && exactIncrement(
      playerAt(training.samples, death.tick - 1, attacker)?.kills_total,
      playerAt(training.samples, death.tick + lag, attacker)?.kills_total,
    ));
  }, 0));
  const best = Math.max(...counts);
  if (best === 0) throw new Error('Training contains no usable attacker counter transitions');
  return { lag: candidateLags[counts.indexOf(best)], counts };
}

export function inferMaskedAttacker(death, { deaths, hits, samples }, lag) {
  const { tick, victim, weapon } = death;
  const before = playerAt(samples, tick - 1, victim);
  const after = playerAt(samples, tick + lag, victim);
  if (before?.is_alive !== true || after?.is_alive !== false || !exactIncrement(before.deaths_total, after.deaths_total)) {
    return { status: 'UNAVAILABLE', reason: 'NO_VERIFIED_DEATH_TRANSITION', hypotheses: [] };
  }
  const competingDeaths = deaths.filter(other => other.tick >= tick && other.tick <= tick + lag);
  const hitters = new Set((hits.get(tick) ?? []).filter(hit => hit.user_steamid === victim && hit.health === 0
    && typeof weapon === 'string' && weapon.length > 0 && hit.weapon === weapon
    && steamId.test(hit.attacker_steamid ?? '')).map(hit => hit.attacker_steamid));
  const hypotheses = [...new Set((samples.get(tick - 1) ?? []).map(row => row.steamid))]
    .filter(id => id !== victim && steamId.test(id ?? '') && hitters.has(id))
    .filter(id => {
      const left = playerAt(samples, tick - 1, id);
      const right = playerAt(samples, tick + lag, id);
      // Scoreboard kills need not increment for team kills or suicide.
      return left?.is_alive === true && [2, 3].includes(left.team_num) && [2, 3].includes(before.team_num)
        && left.team_num !== before.team_num && right?.team_num === left.team_num
        && exactIncrement(left.kills_total, right.kills_total);
    });
  if (hypotheses.length === 1 && competingDeaths.length === 1) return {
    status: 'ESTIMATED', reason: 'ONE_COMPATIBLE_COUNTER_AND_LETHAL_HIT', hypotheses,
  };
  return { status: 'UNAVAILABLE', reason: hypotheses.length > 1 || competingDeaths.length > 1 ? 'AMBIGUOUS' : 'NO_COMPATIBLE_ATTACKER', hypotheses };
}

function evaluate({ labels, ...input }, lag, omitCounterAtDeath = false) {
  const { samples } = input;
  const evaluation = omitCounterAtDeath ? { ...input, samples: new Map([...samples].map(([tick, rows]) =>
    [tick, rows.map(row => ({ ...row, kills_total: undefined }))])) } : input;
  const result = { masked: labels.length, matched: 0, wrong: 0, abstained: 0, ambiguous: 0, expectedAbstentions: 0, reasons: {}, examples: [] };
  input.deaths.forEach((death, index) => {
    const outcome = inferMaskedAttacker(death, evaluation, lag);
    result.reasons[outcome.reason] = (result.reasons[outcome.reason] ?? 0) + 1;
    if (outcome.status === 'ESTIMATED') {
      const correct = outcome.hypotheses[0] === labels[index];
      result[correct ? 'matched' : 'wrong']++;
      if (result.examples.length < 2) result.examples.push({ tick: death.tick, weapon: death.weapon, correct });
    } else {
      result.abstained++;
      if (outcome.reason === 'AMBIGUOUS') result.ambiguous++;
      if (omitCounterAtDeath || !steamId.test(labels[index] ?? '') || labels[index] === death.victim) result.expectedAbstentions++;
    }
  });
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , train, holdout] = process.argv;
  if (!train || !holdout || process.argv.length !== 4 || resolve(train).toLowerCase() === resolve(holdout).toLowerCase()) {
    throw new Error('Usage: node scripts/evaluate-event-reconstruction.mjs <Valve-train.dem> <different-Valve-holdout.dem>');
  }
  const parser = loadNativeParser();
  const training = readEvidence(parser, train);
  const validation = readEvidence(parser, holdout);
  const calibration = trainLag(training);
  const definitions = weaponDefinitions(training);
  console.log(JSON.stringify({
    calibration,
    training: evaluate(training, calibration.lag),
    holdout: evaluate(validation, calibration.lag),
    holdoutWithoutAttackerCounters: evaluate(validation, calibration.lag, true),
    jointlyMasked: {
      training: evaluateJointlyMasked(training, definitions),
      holdout: evaluateJointlyMasked(validation, definitions),
      holdoutWithoutBallistics: evaluateJointlyMasked({ ...validation, shots: new Map(), bullets: new Map() }, definitions),
    },
  }, null, 2));
}
