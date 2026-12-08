import type { TFunction } from 'i18next';

const terms = [
  'kills', 'deaths', 'enemy', 'team', 'self', 'headshot', 'accuracy', 'auto-sniper', 'rifle', 'shotgun',
  'machine-gun', 'knife', 'smoke', 'fire', 'uses', 'share', 'attempts', 'success', 'average', 'median',
  'time', 'fast', 'first', 'late', 'postplant', 'aim', 'position', 'rotation', 'path', 'speed',
  'distance', 'response', 'reaction', 'error', 'visibility', 'opportunity', 'conversion', 'progress', 'recovery', 'lead',
  'equal', 'behind', 'split', 'transfer', 'purchase', 'balance', 'spend', 'armor', 'helmet', 'kit',
  'carryover', 'savings', 'communication', 'intent', 'causality', 'observed', 'count', 'type', 'effect', 'arrival',
  'rank', 'spacing', 'side', 'stage', 'points', 'seconds', 'four-rounds', 'frozen', 'linked', 'advantage',
] as const;
type Term = typeof terms[number];

export function styleVocabulary(t: TFunction<'player'>): Record<Term, string> {
  const entries = t('adaptive-vocabulary', 'Kills|Deaths|Enemy|Team|Self|Headshots|Accuracy|Auto-sniper|Rifle|Shotgun|Machine gun|Knife|Smoke|Fire|Uses|Share|Attempts|Success|Average|Median|Time|Fast|First|Late|After plant|Aim|Position|Rotation|Route|Speed|Distance|Response|Reaction|Error|Visibility|Opportunity|Conversion|Progress|Recovery|Lead|Equal|Behind|Split|Transfer|Purchases|Balance|Spending|Armor|Helmet|Defuse kit|Carryover|Savings|Communication|Intent|Causal impact|Observed|Count|Type|Effect|Arrival|Rank|Spacing|Side|Phase|Points|Seconds|Play at least four rounds on this side to see the chart.|Freeze time|Linked|Advantage').split('|');
  return Object.fromEntries(terms.map((term, index) => [term, entries[index]!])) as Record<Term, string>;
}
