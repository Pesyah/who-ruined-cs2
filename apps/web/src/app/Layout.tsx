import { Suspense, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { brand } from '../brand.js';
import { Icon } from '../shared/ui/Icon.js';
import { usePresence } from '../shared/ui/Disclosure.js';
import { ConnectionStatus, LoadingState } from '../shared/ui/States.js';
import { JobSkeleton, ReportSkeleton } from '../shared/ui/Skeleton.js';
import { LanguageSwitcher } from '../shared/i18n/LanguageSwitcher.js';
import { AsciiField } from '../shared/ui/AsciiField.js';
import { demoBuild } from '../shared/env.js';
import { AuthNavigation } from '../features/auth/index.js';

function HeaderNavigation() {
  const { t } = useTranslation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const menu = usePresence(open);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const desktop = window.matchMedia('(min-width: 56rem)');
    const resize = () => setOpen(false);
    desktop.addEventListener('change', resize);
    document.addEventListener('pointerdown', dismiss);
    return () => {
      desktop.removeEventListener('change', resize);
      document.removeEventListener('pointerdown', dismiss);
    };
  }, [open]);
  return <div ref={root} className="header-navigation" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (open && event.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
  }}>
    <button ref={trigger} className="icon-button mobile-nav-trigger" type="button" aria-label={t('navigation', 'Main navigation')} aria-controls={id} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <Icon name={open ? 'close' : 'list'}/>
    </button>
    <div id={id} className="header-links" data-open={open} data-leaving={menu.leaving}
      inert={menu.leaving && window.matchMedia('(width < 56rem)').matches}>
      <nav aria-label={t('navigation', 'Main navigation')}>
        <NavLink to="/analyze" onClick={() => setOpen(false)}>{t('nav-analyze', 'Analyze a match')}</NavLink>
        <NavLink to="/about" onClick={() => setOpen(false)}>{t('nav-method', 'How it works')}</NavLink>
      </nav>
      <AuthNavigation/>
    </div>
  </div>;
}

export function Layout() {
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const landing = location.pathname === '/';
  const headerRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const root = document.documentElement;
    const updateHeight = () => root.style.setProperty('--site-header-height', `${header.getBoundingClientRect().height}px`);
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(header, { box: 'border-box' });
    return () => {
      observer.disconnect();
      root.style.removeProperty('--site-header-height');
    };
  }, [landing]);
  useEffect(() => {
    document.documentElement.lang = i18n.resolvedLanguage ?? 'en';
    document.documentElement.dir = i18n.dir();
    document.title = brand.name;
    document.querySelector('meta[name="description"]')?.setAttribute('content', t('site-description', 'CS2 match analysis. Explore players, rounds and the evidence behind every result.'));
  }, [i18n, i18n.resolvedLanguage, t]);
  useEffect(() => {
    if (demoBuild || !window.location.hash) window.scrollTo(0, 0);
    document.getElementById('main')?.focus({ preventScroll: true });
  }, [location.pathname]);

  const report = location.pathname.startsWith('/matches/');
  const workspace = location.pathname === '/analyze';
  const fallback = location.pathname.startsWith('/jobs/') ? <JobSkeleton/> : location.pathname.startsWith('/matches/') ? <ReportSkeleton kind={location.pathname.includes('/players/') ? 'player' : 'match'}/> : <LoadingState/>;
  return <div className={`app-shell ${landing ? 'is-landing' : ''} ${report ? 'is-report' : ''} ${workspace ? 'is-workspace' : ''}`}>
    <a className="skip-link" href="#main" onClick={(event) => { event.preventDefault(); document.getElementById('main')?.focus(); }}>{t('skip-content', 'Skip to content')}</a>
    {!landing && !report && !workspace && <AsciiField quiet className="ascii-backdrop"/>}
    {!landing && <header ref={headerRef} className="site-header"><div className="container header-inner">
      <Link to="/" className="brand" aria-label={brand.name}><span className="brand-mark"><Icon name="crosshair" size={23}/></span><span>{brand.shortName}<b>{brand.suffix}</b></span></Link>
      <HeaderNavigation key={`navigation-${location.pathname}`}/>
      <LanguageSwitcher key={location.pathname}/>
    </div></header>}
    <ConnectionStatus/>
    <main id="main" tabIndex={-1} className={landing ? 'main-content landing-main' : 'container main-content'}><div className="route-view" key={location.pathname}><Suspense fallback={fallback}><Outlet/></Suspense></div></main>
    {!landing && <footer className="container site-footer"><span className="footer-brand"><Icon name="crosshair" size={16}/>{brand.name}</span><p>{t('evidence-disclaimer', 'Match facts are evidence, not proof of tactical blame or intent.')}</p><Link to="/about">{t('nav-method', 'How it works')} <span aria-hidden="true">↗</span></Link></footer>}
  </div>;
}

