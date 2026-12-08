import assert from 'node:assert/strict';
import { reviewMatchCoverage } from '../packages/match-domain/dist/index.js';

const profile = process.argv.find(arg => arg.startsWith('--profile='))?.slice('--profile='.length);
const strict = process.argv.includes('--strict');
assert.match(profile ?? '', /^7656119\d{10}$/, 'Supply --profile=<SteamID64> for the authorized local dev corpus');
const base = 'http://127.0.0.1:5173/api/v1';

async function get(path) {
  const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`);
  return response.json();
}

const files = new Map();
const visited = new Set();
let cursor = null;
do {
  if (visited.has(cursor)) throw new Error('DUPLICATE_PROFILE_PAGE');
  visited.add(cursor);
  const params = new URLSearchParams({ limit: '20' });
  if (cursor) params.set('cursor', cursor);
  const page = await get(`/players/${profile}/profile/matches?${params}`);
  for (const match of page.matches) files.set(match.fileSha256, match.matchId);
  cursor = page.nextCursor;
} while (cursor);

const summary = { demos: files.size, recordedRounds: 0, serverCountBoundMatches: 0, missingRounds: 0, unexpectedRounds: 0, completeRounds: 0,
  roundsWithGaps: 0, roundsNotVerified: 0, contradictions: 0, unexplainedCounterGaps: 0,
  recoveredFacts: 0, methods: {}, families: {} };
for (const [sha, id] of files) {
  const match = await get(`/matches/${encodeURIComponent(id)}`);
  assert.equal(match.fileSha256, sha);
  assert.equal(match.matchId, id);
  const audit = reviewMatchCoverage(match);
  summary.recordedRounds += audit.rounds.length;
  summary.serverCountBoundMatches += Number(audit.expected != null);
  summary.missingRounds += audit.missingOrdinals.length;
  if (audit.expected !== null) {
    const observed = new Set(audit.rounds.map(round => round.ordinal).filter(ordinal => ordinal <= audit.expected));
    summary.unexpectedRounds += audit.rounds.length - observed.size;
  }
  summary.completeRounds += audit.fullRounds;
  for (const key of ['contradictions', 'unexplainedCounterGaps', 'recoveredFacts']) {
    summary[key] += audit[key];
  }
  for (const [method, count] of Object.entries(audit.methods)) summary.methods[method] = (summary.methods[method] ?? 0) + count;
  for (const { families } of audit.rounds) {
    summary.roundsWithGaps += Number(families.some(family => family.status === 'GAP'));
    summary.roundsNotVerified += Number(families.some(family => family.status === 'UNVERIFIED'));
    for (const { family, status, reasons } of families) {
      const totals = summary.families[family] ??= { COVERED: 0, GAP: 0, UNVERIFIED: 0, NOT_APPLICABLE: 0, reasons: {} };
      totals[status]++;
      for (const reason of reasons) totals.reasons[reason] = (totals.reasons[reason] ?? 0) + 1;
    }
  }
}
console.log(JSON.stringify(summary, null, 2));
if (strict && (summary.demos < 100 || summary.serverCountBoundMatches !== summary.demos || summary.missingRounds > 0 || summary.unexpectedRounds > 0
  || summary.completeRounds !== summary.recordedRounds || summary.contradictions > 0 || summary.unexplainedCounterGaps > 0)) process.exitCode = 2;
