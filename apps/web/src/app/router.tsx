import { lazy, Suspense } from 'react';
import { createBrowserRouter, createHashRouter } from 'react-router-dom';
import { demoBuild, previewEnabled } from '../shared/env.js';
import { SteamReturnPage } from '../features/auth/SteamSignIn.js';
import { Layout } from './Layout.js';
import { LandingPage } from '../pages/LandingPage.js';
import { RouteError } from './RouteError.js';
import { LoginPage, RegisterPage } from '../features/auth/index.js';
import { AnalyticsSkeleton } from '../features/player-profile/analytics/AnalyticsSkeleton.js';

const HomePage = lazy(() => import('../pages/HomePage.js').then(({ HomePage }) => ({ default: HomePage })));
const JobPage = lazy(() => import('../pages/JobPage.js').then(({ JobPage }) => ({ default: JobPage })));
const MatchPage = lazy(() => import('../pages/MatchPage.js').then(({ MatchPage }) => ({ default: MatchPage })));
const MatchReplayPage = lazy(() => import('../pages/MatchReplayPage.js').then(({ MatchReplayPage }) => ({ default: MatchReplayPage })));
const PlayerPage = lazy(() => import('../pages/PlayerPage.js').then(({ PlayerPage }) => ({ default: PlayerPage })));
const PlayerProfilePage = lazy(() => import('../features/player-profile/index.js').then(({ PlayerProfilePage }) => ({ default: PlayerProfilePage })));
const PersonalProfilePage = lazy(() => import('../features/player-profile/index.js').then(({ PersonalProfilePage }) => ({ default: PersonalProfilePage })));
const PlayerAnalyticsPage = lazy(() => import('../features/player-profile/analytics/PlayerAnalyticsPage.js').then(({ PlayerAnalyticsPage }) => ({ default: PlayerAnalyticsPage })));
const AboutPage = lazy(() => import('../pages/AboutPage.js').then(({ AboutPage }) => ({ default: AboutPage })));
const NotFoundPage = lazy(() => import('../pages/AboutPage.js').then(({ NotFoundPage }) => ({ default: NotFoundPage })));
const PreviewPage = previewEnabled ? lazy(() => import('../preview/PreviewPage.js')) : null;
export const router = (demoBuild ? createHashRouter : createBrowserRouter)([{
  element: <Layout/>, errorElement: <RouteError/>,
  children: [
    { path: '/', element: <LandingPage/> },
    { path: '/analyze', element: <HomePage/> },
    { path: '/jobs/:jobId', element: <JobPage/> },
    { path: '/matches/:matchId', element: <MatchPage/> },
    { path: '/matches/:matchId/players/:playerId', element: <PlayerPage/> },
    { path: '/about', element: <AboutPage/> },
    ...(!demoBuild ? [
      { path: '/auth/steam', element: <SteamReturnPage/> },
      { path: '/matches/:matchId/replay', element: <MatchReplayPage/> },
      { path: '/login', element: <LoginPage/> },
      { path: '/register', element: <RegisterPage/> },
      { path: '/profile', element: <PersonalProfilePage/> },
      { path: '/profile/analytics', element: <Suspense fallback={<AnalyticsSkeleton/>}><PlayerAnalyticsPage/></Suspense> },
      { path: '/players/:steamId', element: <PlayerProfilePage/> },
    ] : []),
    ...(PreviewPage ? [{ path: '/preview/:scenario?', element: <PreviewPage/> }, { path: '/preview/:scenario/players/:playerId', element: <PreviewPage/> }] : []),
    { path: '*', element: <NotFoundPage/> },
  ],
}]);

