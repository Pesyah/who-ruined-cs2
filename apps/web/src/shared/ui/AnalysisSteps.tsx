import { useTranslation } from 'react-i18next';
import { Icon } from './Icon.js';

export function AnalysisSteps({ landing = false }: { landing?: boolean }) {
  const { t } = useTranslation('home');
  const steps = [
    { icon: 'upload', title: t('step-upload', 'Bring your match'), detail: t('step-upload-text', 'Upload a recorded CS2 demo.') },
    { icon: 'rounds', title: t('step-reconstruct', 'Reconstruct the rounds'), detail: t('step-reconstruct-text', 'Follow teams, scores and parsed events.') },
    { icon: 'chart', title: t('step-understand', 'Read the evidence'), detail: t('step-understand-text', 'Available facts, with gaps clearly marked.') },
  ] as const;
  const Heading = landing ? 'h2' : 'h3';
  return <ol className={landing ? 'landing-features' : 'workflow-steps'} aria-label={t('workflow', 'How analysis works')}>
    {steps.map((step, index) => <li key={step.icon}>
      {!landing && <span className="step-number" aria-hidden="true">0{index + 1}</span>}
      <span className="workflow-icon"><Icon name={step.icon} size={22}/></span>
      <div><Heading>{step.title}</Heading><p>{step.detail}</p></div>
    </li>)}
  </ol>;
}
