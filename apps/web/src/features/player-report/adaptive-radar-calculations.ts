import type { AdaptivePlayerStyle } from '@who-ruined/contracts';
import type { TFunction } from 'i18next';
import { styleVocabulary } from './adaptive-radar-vocabulary.js';

type Metric = AdaptivePlayerStyle['metrics'][number];

export function calculationTerms(t: TFunction<'player'>) {
  const [played, enemyKills, knownHeadshots, knownWeapons, grenadeUses, completeGrenades, contact,
    opening, blindsCombined, successfulDuels, openingUses, weaponClass, linkedBlinds, movement, timedPositions, shots] =
    t('adaptive-calculation-terms', 'All rounds played|All established enemy kills|Kills with known headshot status|Kills with a known weapon class|All established grenade uses|Grenade uses from rounds with complete observations|First enemy bullet hit|First enemy kill|Enemy blind time without double-counting overlaps|Opening duels won|Grenade uses with a known order relative to first contact|Weapon class|Enemy blind time linked to a flash|Distance travelled|Time covered by adjacent alive position samples|Shots fired').split('|');
  return { played: played!, enemyKills: enemyKills!, knownHeadshots: knownHeadshots!, knownWeapons: knownWeapons!,
    grenadeUses: grenadeUses!, completeGrenades: completeGrenades!, contact: contact!, opening: opening!,
    blindsCombined: blindsCombined!, successfulDuels: successfulDuels!, openingUses: openingUses!, weaponClass: weaponClass!,
    linkedBlinds: linkedBlinds!, movement: movement!, timedPositions: timedPositions!, shots: shots! };
}

export function explainStyleCalculation(datum: Metric, label: string, t: TFunction<'player'>): string {
  const { metricId: id, formulaVersion, denominator, unit } = datum.measurement;
  const old = formulaVersion === '1';
  const term = calculationTerms(t);
  const words = styleVocabulary(t);
  const rounds = t('round-history-short', { ns: 'match', defaultValue: 'Rounds' });
  let numerator = label;
  let base = words.opportunity;
  if (id.startsWith('adr.')) {
    numerator = t('source-damage', { ns: 'match', defaultValue: 'Damage' }) + ' (HP)';
    base = term.played;
  } else if (id.startsWith('kast.')) {
    numerator = t('metrics-kast-rounds', { ns: 'match', defaultValue: 'KAST rounds' }) + ' (K ∨ A ∨ S ∨ T)';
    base = term.played;
  } else if (id === 'combat.headshot.share') {
    numerator = words.headshot;
    base = old ? term.knownHeadshots : term.enemyKills;
  } else if (id.startsWith('combat.weapon.killshare.')) {
    base = old ? term.knownWeapons : term.enemyKills;
  } else if (id === 'kd.verified' || id === 'kda.m2') {
    numerator = id === 'kda.m2' ? words.kills + ' + ' + t('radar-assists-caption', 'Assists') : words.kills;
    base = words.deaths;
  } else if (id === 'open.duel.participation' || id === 'open.contact.participation') {
    base = old ? (id === 'open.duel.participation' ? term.opening : term.contact) : term.played;
  } else if (id === 'open.duel.winrate') {
    numerator = t('adaptive-opening-wins', 'Opening duel wins');
    base = t('radar-entry', 'Opening duels');
  } else if (id === 'death.traded.rate.canonical') {
    numerator = t('adaptive-traded-deaths', 'Deaths traded');
    base = words.deaths + ' · ' + words.enemy;
  } else if (id.startsWith('utility.type.share.')) {
    base = old ? term.completeGrenades : term.grenadeUses;
  } else if (id.startsWith('utility.opening.use.')) {
    base = term.openingUses;
  } else if (id === 'utility.impact.peruse.flash' || id === 'utility.effect.linked.rate.flash') {
    numerator = id === 'utility.impact.peruse.flash' ? term.linkedBlinds : words.linked + ' · ' + t('adaptive-flash-uses', 'Flash uses');
    base = old ? words.linked + ' · ' + t('adaptive-flash-uses', 'Flash uses') : t('adaptive-flash-uses', 'Flash uses');
  } else if (id.startsWith('clutch.conversion.')) {
    numerator = t('profile-clutch-wins', 'Clutch wins');
    base = t('impact-clutch', 'Clutch') + ' · ' + words.opportunity;
  } else if (id === 'movement.speed.sampled') {
    numerator = term.movement;
    base = term.timedPositions;
  } else if (id.startsWith('weapon.active.share.')) {
    base = words.time + ' · ' + words.observed;
  } else if (id.startsWith('weapon.freeze.share.') || id.startsWith('economy.loadout.')) {
    base = words.frozen + ' · ' + words.observed;
  } else if (unit === 'PER_ROUND' || unit === 'PER_10_ROUNDS' || unit === 'SECONDS_PER_ROUND') {
    base = old && id.startsWith('utility.use.rate.') ? words.observed + ' · ' + rounds : term.played;
  } else if (unit === 'PER_MINUTE' || unit === 'HP_PER_MINUTE') {
    base = [words.time, words.seconds, id.endsWith('.postplant') ? words.postplant : words.late].join(' · ');
  } else if (unit === 'SECONDS_PER_USE' || unit === 'HP_PER_USE' || id.startsWith('utility.effect.linked.rate.')) {
    base = words.uses;
  } else if (id === 'survival.verified') {
    numerator = rounds + ' · ' + t('replay-3d-alive', { ns: 'match', defaultValue: 'Alive' });
    base = old ? words.observed + ' · ' + rounds : term.played;
  } else if (id === 'objective.attempt.completion') {
    numerator = words.success + ' · ' + t('family-objectives', 'Objectives');
    base = words.attempts;
  } else if (id === 'postplant.conversion.verified') {
    numerator = t('profile-wins', 'Wins') + ' · ' + words.postplant;
    base = words.opportunity + ' · ' + words.postplant;
  }
  return denominator === null
    ? t('adaptive-calculation-measure', 'The calculation measures {{quantity}} within the selected scope.', { quantity: numerator })
    : t('adaptive-calculation-divide', 'Divide {{numerator}} by {{denominator}} within the selected scope.', { numerator, denominator: base });
}
