import { useTranslation } from 'react-i18next';
import { tacticalAppearance, type TacticalEvent, type TacticalKind } from './tactical-events.js';

export function ReplayTacticalNotices({ events }: { events: readonly TacticalEvent[] }) {
  const { t } = useTranslation('match');
  function label(kind: TacticalKind): string {
    switch (kind) {
      case 'FLASH_DETONATE': return t('replay-tactical-flash', 'Flash detonated');
      case 'HE_DETONATE': return t('replay-tactical-he', 'HE detonated');
      case 'SMOKE_DETONATE': return t('replay-tactical-smoke', 'Smoke deployed');
      case 'INFERNO_START': return t('replay-tactical-fire-start', 'Fire started');
      case 'INFERNO_EXPIRE': return t('replay-tactical-fire-end', 'Fire ended');
      case 'BOMB_EXPLODED': return t('recorded-explosion', { ns: 'translation', defaultValue: 'Bomb exploded' });
    }
  }
  const kinds = [...new Set(events.map(event => event.kind))];
  if (kinds.length === 0) return null;
  return <ul className="replay-tactical-notices" aria-label={t('replay-tactical-events', 'Tactical events')}>
    {kinds.map(kind => <li key={kind}><span aria-hidden="true" style={{ color: `var(${tacticalAppearance[kind].color})` }}>{tacticalAppearance[kind].glyph}</span>{label(kind)}</li>)}
  </ul>;
}
