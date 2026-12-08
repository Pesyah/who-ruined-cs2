import type { AdaptivePlayerStyle, PlayerStyleUnit } from '@who-ruined/contracts';
import type { TFunction } from 'i18next';
import { styleVocabulary } from './adaptive-radar-vocabulary.js';
import { calculationTerms } from './adaptive-radar-calculations.js';

type Datum = AdaptivePlayerStyle['metrics'][number];

export function createStyleLabels(t: TFunction<'player'>): (datum: Datum) => string {
  const describe = makeDescriptor(t);
  return datum => styleLabel(datum.measurement.metricId, t, describe);
}

function styleLabel(metricId: string, t: TFunction<'player'>, describe: (metricId: string) => string): string {
  switch (metricId) {
    case 'adr.verified': return 'ADR';
    case 'kast.verified':
    case 'kast.canonical': return 'KAST';
    case 'combat.kpr.verified': return 'KPR';
    case 'combat.dpr.verified': return 'DPR';
    case 'combat.apr.verified': return 'APR';
    case 'kd.verified': return 'K/D';
    case 'combat.headshot.share': return 'HS%';
    case 'open.duel.participation': return t('radar-entry', 'Opening duels') + ' · ' + styleVocabulary(t).share;
    case 'open.duel.winrate': return t('radar-entry', 'Opening duels') + ' · ' + t('profile-win-rate', 'Win rate');
    case 'open.contact.participation': return calculationTerms(t).contact + ' · ' + styleVocabulary(t).share;
    case 'open.contact.latency': return calculationTerms(t).contact + ' · ' + styleVocabulary(t).time;
    case 'open.kills.m2': return t('opening-kills', { ns: 'match', defaultValue: 'Opening K' });
    case 'open.deaths.m2': return t('opening-deaths', { ns: 'match', defaultValue: 'Opening D' });
    case 'trade.kills.canonical': return t('trades', { ns: 'match', defaultValue: 'Trades' });
    case 'trade.delay.canonical': return t('adaptive-trade-delay', 'Trade delay');
    case 'death.traded.rate.canonical': return t('adaptive-traded-deaths', 'Deaths traded');
    case 'death.time.median': return t('adaptive-death-time', 'Time until death');
    case 'assists.nonflash.fixed': return t('assists-nonflash', 'Non-flash assists');
    case 'assists.flash.m2': return t('assists-flash', 'Flash assists');
    case 'utility.blind.count.enemy.m2':
    case 'utility.blind.count.enemy.measured': return t('metrics-enemies-flashed', { ns: 'match', defaultValue: 'Enemies flashed' });
    case 'utility.flash.enemy.union.seconds': return calculationTerms(t).blindsCombined;
    case 'utility.blind.seconds.enemy.m2': return t('metrics-enemy-blind', { ns: 'match', defaultValue: 'Enemy blind time (seconds)' });
    case 'utility.blind.seconds.team.m2': return t('metrics-team-blind', { ns: 'match', defaultValue: 'Team blind time (seconds)' });
    case 'utility.use.flash.m2': return t('adaptive-flash-uses', 'Flash uses');
    case 'utility.use.smoke.m2': return t('adaptive-smoke-uses', 'Smoke uses');
    case 'utility.damage.he.enemy.verified': return t('he-damage', { ns: 'match', defaultValue: 'HE damage' });
    case 'utility.damage.fire.enemy.verified': return t('fire-damage', { ns: 'match', defaultValue: 'Fire damage' });
    case 'utility.damage.he.team.verified': return t('metrics-he-team', { ns: 'match', defaultValue: 'HE team damage' });
    case 'utility.damage.fire.team.verified': return t('metrics-fire-team', { ns: 'match', defaultValue: 'Fire team damage' });
    case 'multikill.rate.fixed': return t('radar-multikill', 'Multi-kills');
    case 'multikill.rounds.2.m2': return t('important-double-kill', 'Double kill');
    case 'multikill.rounds.3.m2': return t('important-triple-kill', 'Triple kill');
    case 'multikill.rounds.4.m2': return t('important-four-kill', 'Four kills');
    case 'multikill.rounds.5plus.m2': return t('important-ace', 'Ace');
    case 'clutch.wins.fixed': return t('impact-clutch', 'Clutch');
    case 'clutch.points.fixed': return t('clutch-points', 'Clutch points');
    case 'economy.freeze.mean': return t('adaptive-equipment', 'Equipment value');
    case 'combat.weapon.killshare.awp': return t('adaptive-awp-share', 'AWP kill share');
    case 'combat.weapon.hp.awp': return t('adaptive-awp-damage', 'AWP damage');
    case 'movement.distance.sampled': return calculationTerms(t).movement;
    case 'movement.speed.sampled': return styleVocabulary(t).speed;
    case 'position.team.spacing': return styleVocabulary(t).spacing + ' · ' + styleVocabulary(t).team;
    case 'weapon.shots': return calculationTerms(t).shots;
    case 'weapon.bullet.accuracy': return calculationTerms(t).shots + ' · ' + styleVocabulary(t).accuracy;
    default: return describe(metricId);
  }
}

function makeDescriptor(t: TFunction<'player'>): (metricId: string) => string {
  const words = styleVocabulary(t);
  const rounds = t('round-history-short', { ns: 'match', defaultValue: 'Rounds' });
  const clutch = t('impact-clutch', 'Clutch');
  const trades = t('trades', { ns: 'match', defaultValue: 'Trades' });
  const assists = t('radar-assists-caption', 'Assists');
  const damage = t('source-damage', { ns: 'match', defaultValue: 'Damage' });
  const objective = t('family-objectives', 'Objectives');
  const flash = t('source-flashes', { ns: 'match', defaultValue: 'Flashes' });
  const equipment = t('adaptive-equipment', 'Equipment value');
  const terms: Readonly<Record<string, string>> = {
    ...words,
    kill: words.kills, death: words.deaths, shots: words.attempts, bullet: words.accuracy, throw: words.uses,
    use: words.uses, window: words.time, winrate: words.share, rate: words.average, killshare: words.kills + ' %', block: words.effect,
    disruption: words.effect, hit: damage, impact: words.effect, attempts: words.attempts, attempt: words.attempts,
    donor: words.team, saved: words.savings, money: words.balance, spend: words.spend, events: words.count, shot: words.attempts,
    measurement: words.observed, measured: words.observed, sampled: words.observed, delay: words.time, latency: words.time,
    blind: flash, assisted: assists, nonflash: t('assists-nonflash', 'Non-flash assists'),
    contact: words.first, vision: words.visibility, timing: words.time, phase: words.stage, seconds: words.seconds,
    late: words.late, open: words.first, opening: words.first, parity: words.equal, ahead: words.lead,
    deficit: words.behind, lowergear: equipment + ' ↓', gap: 'Δ', mean: words.average, dwell: words.time,
    shift: words.rotation, lead: words.lead, create: words.progress, rejoin: words.team, movement: words.speed,
    opportunities: words.opportunity, quality: words.accuracy, completion: words.success, progress: words.progress,
    exposure: rounds, active: words.observed, freeze: words.frozen, coverage: t('rating-coverage', 'Verified coverage'),
    round: rounds, rounds, result: t('award-outcome', { ns: 'match', defaultValue: 'Outcome' }),
    wins: t('profile-wins', 'Wins'), losses: t('profile-losses', 'Losses'),
    combat: t('family-combat', 'Combat'), weapon: t('metrics-weapon', { ns: 'match', defaultValue: 'Weapon' }),
    context: t('family-context', 'Context'), objective, objectives: objective, clutch, trade: trades, assists, damage, flash,
    grenade: t('metrics-grenades', { ns: 'match', defaultValue: 'Grenades' }),
    pistol: t('metrics-pistol', { ns: 'match', defaultValue: 'Pistol' }),
    bomb: 'C4', plant: t('metrics-plants', { ns: 'match', defaultValue: 'Bomb plants' }),
    defuse: t('metrics-defuses', { ns: 'match', defaultValue: 'Bomb defuses' }),
    explosion: t('metrics-explosions', { ns: 'match', defaultValue: 'Bomb explosions' }),
    hostage: t('profile-hostages', 'Hostage rescues'),
    economy: t('source-economy', { ns: 'match', defaultValue: 'Economy' }), loadout: equipment, value: equipment,
    multikill: t('radar-multikill', 'Multi-kills'), survival: t('metrics-survived', { ns: 'match', defaultValue: 'Rounds without a recorded death' }),
    participation: t('metrics-opportunities', { ns: 'match', defaultValue: 'Counted opportunities' }),
    suicides: t('metrics-suicides', { ns: 'match', defaultValue: 'Suicides' }),
    teamkills: t('metrics-team-kills', { ns: 'match', defaultValue: 'Team kills' }),
    traded: t('metrics-deaths-traded', { ns: 'match', defaultValue: 'Deaths traded' }),
    untraded: t('metrics-untraded', { ns: 'match', defaultValue: 'Untraded deaths' }),
    utility: t('radar-utility', 'Utility'), support: t('family-support', 'Support'),
    death_related: t('family-death-related', 'Death-related'), direct_harm: t('family-direct-harm', 'Direct harm'),
    round_impact: t('family-impact', 'Round impact'), causalImpact: words.causality,
    rating: t('rating', { ns: 'match', defaultValue: 'Rating' }), award: t('profile-awards', 'Awards'),
    fixed: t('adaptive-classic', 'Classic'), family: t('final-attribution', 'Final attribution'),
    eco: 'Eco', force: equipment + ' ↗', full: equipment + ' ↑', ssg08: 'SSG 08', taser: 'Zeus x27',
    retake: objective + ' ↩', lineup: words.path, repeat: '×', union: '∪', perthrow: '/ ' + words.uses, peruse: '/ ' + words.uses,
    bycontext: '', canonical: '', tactics: '', class: '', site: 'A/B', verified: '', to: '', rescue: '',
    tracking: words.aim, total: 'Σ', '5plus': '5+',
    'flash-support': flash + ' · ' + assists, 'non-flash-assist-support': t('assists-nonflash', 'Non-flash assists'),
    'trade-specialist': trades, 'clutch-specialist': clutch, 'multikill-specialist': t('radar-multikill', 'Multi-kills'),
    'entry-specialist': t('radar-entry', 'Opening duels'), 'utility-damage-specialist': damage, 'objective-specialist': objective,
  };
  const short = /^(?:[1-5]|1v[1-5]|adr|apr|awp|dpr|evp|h3|he|kda|kd|kast|kpr|m2|ms|smg|hp)$/u;
  return metricId => {
    const tag = (word: string) => terms[word] ?? (short.test(word) ? word.toUpperCase() : undefined);
    const utility = /^utility\.(?:use\.(rate)|type\.(share)|opening\.(use)|(use))\.(flash|he|fire|smoke)(?:\.m2)?$/u.exec(metricId);
    if (utility) {
      const type = tag(utility[5]!);
      if (utility[1]) return [type, words.uses, rounds].join(' · ');
      if (utility[2]) return [type, words.share, words.uses].join(' · ');
      if (utility[3]) return [type, words.uses].join(' · ') + ' < ' + calculationTerms(t).contact;
      return [type, words.uses].join(' · ');
    }
    const bracket = /^clutch\.(opportunities|progress|conversion)\.(1v[1-5])$/u.exec(metricId);
    if (bracket) {
      const measure = bracket[1] === 'opportunities' ? words.opportunity
        : bracket[1] === 'progress' ? words.kills : t('profile-win-rate', 'Win rate');
      return [clutch, bracket[2], measure].join(' · ');
    }
    const usage = /^weapon\.(active|freeze)\.(share|rounds)\.([a-z0-9-]+)$/u.exec(metricId);
    if (usage) {
      const measure = usage[1] === 'freeze' ? words.frozen : usage[2] === 'share' ? words.time : rounds;
      return [tag(usage[3]!), measure, ...(usage[2] === 'share' ? [words.share] : [])].join(' · ');
    }
    const tokens = metricId.split('.');
    const weapon = /^(?:combat\.weapon\.(?:kills|killshare|hp)|weapon\.(?:active|freeze)\.(?:rounds|share))\.([a-z0-9-]+)$/u.exec(metricId)?.[1];
    const compact = weapon === undefined ? tokens : [weapon, ...tokens.slice(1, -1).filter(token => token !== 'weapon')];
    const parts = compact.map(tag);
    if (parts.some(part => part === undefined)) return t('radar-insufficient-data', 'The demo has too little data to calculate this metric.');
    return [...new Set(parts.filter(Boolean))].join(' · ');
  };
}

export function styleFormula(datum: Datum, label: string, locale: string | undefined, t: TFunction<'player'>): string {
  const { unit, rawValue, numerator, denominator } = datum.measurement;
  const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
  if (datum.measurement.metricId.startsWith('kast.') && denominator !== null) {
    return 'KAST = 100 × (' + numbers.format(numerator) + ' ÷ ' + numbers.format(denominator) + ')';
  }
  if (denominator === null) return label + ' = ' + formatStyleValue(rawValue, unit, locale, t);
  const scale = unit === 'PERCENT' ? 100 : unit === 'PER_10_ROUNDS' ? 10 : unit === 'PER_MINUTE' || unit === 'HP_PER_MINUTE' ? 60 : 1;
  const arithmetic = [scale !== 1 ? numbers.format(scale) + ' × ' : '', numbers.format(numerator), ' ÷ ', numbers.format(denominator)].join('');
  return label + ' = ' + arithmetic;
}

export function styleReason(reason: AdaptivePlayerStyle['axes'][number]['reason'], t: TFunction<'player'>): string {
  switch (reason) {
    case 'STRENGTH': return t('adaptive-strength', 'Stands out as a strength against comparable players.');
    case 'WEAKNESS': return t('adaptive-weakness', 'Stands out as a weakness against comparable players.');
    case 'STYLE_HIGH':
    case 'STYLE_LOW': return t('adaptive-style-reason', 'Unusually high or low for this match. The axis describes style.');
    case 'RARE_ACHIEVEMENT': return t('adaptive-rare', 'An achievement that was rare in this match.');
  }
}

export function styleCategory(category: string, t: TFunction<'player'>): string {
  switch (category) {
    case 'combat': return t('family-combat', 'Combat');
    case 'damage': return t('source-damage', { ns: 'match', defaultValue: 'Damage' });
    case 'participation':
    case 'coverage': return t('rating-coverage', 'Verified coverage');
    case 'opening': return t('radar-entry', 'Opening duels');
    case 'trade': return t('trades', { ns: 'match', defaultValue: 'Trades' });
    case 'multikill': return t('radar-multikill', 'Multi-kills');
    case 'clutch': return t('impact-clutch', 'Clutch');
    case 'context': return t('family-context', 'Context');
    case 'harm': return t('family-direct-harm', 'Direct harm');
    case 'precision':
    case 'weapon': return t('metrics-weapon', { ns: 'match', defaultValue: 'Weapon' });
    case 'utility-use':
    case 'utility-damage': return t('radar-utility', 'Utility');
    case 'flash': return t('source-flashes', { ns: 'match', defaultValue: 'Flashes' });
    case 'assists': return t('radar-assists-caption', 'Assists');
    case 'objective': return t('family-objectives', 'Objectives');
    case 'economy': return t('adaptive-equipment', 'Equipment value');
    case 'rating': return t('active-rating', 'Active participation rating');
    case 'award': return 'EVP';
    case 'position': return styleVocabulary(t).position;
    case 'aim': return styleVocabulary(t).aim;
    default: return t('adaptive-all', 'All metrics');
  }
}

export function formatStyleValue(value: number, unit: PlayerStyleUnit, locale: string | undefined, t: TFunction<'player'>): string {
  const format = (options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, { maximumFractionDigits: 2, ...options });
  if (unit === 'PERCENT') return format({ style: 'percent' }).format(value / 100);
  if (unit === 'USD') return format({ style: 'currency', currency: 'USD', minimumFractionDigits: 0 }).format(value);
  if (unit === 'SECONDS' || unit === 'MILLISECONDS' || unit === 'DEGREES') {
    return format({ style: 'unit', unit: unit === 'SECONDS' ? 'second' : unit === 'MILLISECONDS' ? 'millisecond' : 'degree', unitDisplay: 'narrow' }).format(value);
  }
  const scale = {
    COUNT: '×', RATIO: '', POINTS: '', HP: 'HP', HP_PER_ROUND: 'HP', HP_PER_USE: 'HP',
    HP_PER_MINUTE: 'HP', SECONDS_PER_ROUND: format({ style: 'unit', unit: 'second', unitDisplay: 'narrow' }).format(value),
    SECONDS_PER_USE: format({ style: 'unit', unit: 'second', unitDisplay: 'narrow' }).format(value),
    SOURCE_UNITS: 'u', SOURCE_UNITS_PER_SECOND: 'u/s',
  };
  if (unit === 'PER_ROUND' || unit === 'HP_PER_ROUND' || unit === 'SECONDS_PER_ROUND' || unit === 'PER_10_ROUNDS') {
    const number = unit === 'SECONDS_PER_ROUND' ? scale.SECONDS_PER_ROUND : format().format(value);
    return t('adaptive-per-rounds', '{{value}} / {{rounds}} r', {
      value: unit === 'HP_PER_ROUND' ? number + ' HP' : number, rounds: format().format(unit === 'PER_10_ROUNDS' ? 10 : 1),
    });
  }
  if (unit === 'PER_MINUTE' || unit === 'HP_PER_MINUTE') {
    return format().format(value) + (unit === 'HP_PER_MINUTE' ? ' HP' : '') + ' / ' + format({ style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(1);
  }
  if (unit === 'HP_PER_USE' || unit === 'SECONDS_PER_USE') {
    return t('adaptive-per-use', '{{value}} / use', {
      value: unit === 'HP_PER_USE' ? format().format(value) + ' HP' : scale.SECONDS_PER_USE,
    });
  }
  const suffix = scale[unit];
  return format().format(value) + (suffix ? ' ' + suffix : '');
}
