import { createInstance } from 'i18next';
import { expect, it } from 'vitest';
import type { AdaptivePlayerStyle } from '@who-ruined/contracts';
import player from '../../shared/i18n/locales/ru/player.json';
import match from '../../shared/i18n/locales/ru/match.json';
import { explainStyleCalculation } from './adaptive-radar-calculations.js';
import { createStyleLabels, styleFormula } from './adaptive-radar-labels.js';

type Metric = AdaptivePlayerStyle['metrics'][number];

function datum(metricId: string, version: '1' | '2'): Metric {
  return {
    label: 'Registry label', formula: 'Registry formula', category: 'weapon', direction: 'HIGHER',
    measurement: {
      metricId, formulaVersion: version, unit: 'PERCENT', source: 'NORMALIZED_EVENTS',
      rawValue: 25, numerator: 1, denominator: 4, availability: 'PARTIAL', reason: 'INCOMPLETE_OBSERVATIONS',
      coverage: { unit: 'OPPORTUNITIES', observed: 3, expected: 4, roundIds: null },
      evidence: { kind: 'NONE', eventIds: [], roundIds: [], truncated: false },
    },
  };
}

it('gives distinct Russian labels to overlap-safe and summed blinding durations', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'ru', fallbackLng: false, resources: { ru: { player, match } } });
  const label = createStyleLabels(i18n.getFixedT('ru', 'player'));
  expect(label(datum('utility.flash.enemy.union.seconds', '1'))).toContain('перекрытий');
  expect(label(datum('utility.blind.seconds.enemy.m2', '1'))).not.toContain('перекрытий');
  expect(label(datum('movement.distance.sampled', '1'))).toBe('Пройденное расстояние');
});

it('explains the stored headshot denominator separately from numeric substitution', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'ru', fallbackLng: false, resources: { ru: { player, match } } });
  const t = i18n.getFixedT('ru', 'player');
  const current = datum('combat.headshot.share', '2');
  const previous = datum('combat.headshot.share', '1');
  expect(explainStyleCalculation(current, 'HS%', t)).toContain('Все установленные убийства противников');
  expect(explainStyleCalculation(previous, 'HS%', t)).toContain('Убийства с известным признаком попадания в голову');
  expect(styleFormula(current, 'HS%', 'ru', t)).toBe('HS% = 100 × 1 ÷ 4');
});
