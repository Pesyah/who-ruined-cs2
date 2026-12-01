import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LoadingManager, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { MatchData, ReplayMetadata, ReplayRoundArtifact } from '@who-ruined/contracts';
import { replayStatesAtTick } from '../geometry.js';
import { boundReplayRound } from '../tactical-events.js';
import { readSceneBundle, ReplaySceneError, type LocalSceneFiles, type MapManifest, type SceneFailure } from './asset.js';
import { createReplayRenderer, disposeSceneAssets, validateSceneBudget } from './renderer.js';
import './scene.css';

type Props = {
  metadata: ReplayMetadata;
  round: ReplayRoundArtifact;
  tick: number;
  selectedPlayerId: string | null;
  match: MatchData | undefined;
  files: LocalSceneFiles | null;
  onFiles: (files: LocalSceneFiles) => void;
  onReady: (ready: boolean) => void;
};

async function loadAsset(files: LocalSceneFiles, signal: AbortSignal): Promise<{ roots: Object3D[]; model: Object3D; manifest: MapManifest }> {
  const { bytes, manifest } = await readSceneBundle(files);
  signal.throwIfAborted();
  const manager = new LoadingManager().setURLModifier(url => {
    if (!url.startsWith('blob:')) throw new ReplaySceneError('bundle');
    return url;
  });
  const gltf = await new GLTFLoader(manager).parseAsync(bytes, '');
  const roots = [...new Set([gltf.scene, ...gltf.scenes])];
  try { validateSceneBudget(gltf.scene); }
  catch (error) {
    disposeSceneAssets(roots);
    throw error;
  }
  return { roots, model: gltf.scene, manifest };
}

export default function ReplayScene3D(props: Props) {
  const { t } = useTranslation('match');
  const [invalid, setInvalid] = useState(false);
  const description = t('replay-3d-local', 'Choose the map GLB and its calibration JSON. Files stay on this device.');

  return <section className="replay-3d">
    <label className="select-label">
      <span>{description}</span>
      <input type="file" accept=".glb,.json" multiple onChange={event => {
        const selected = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (selected.length === 0) return;
        const glb = selected.find(file => /\.glb$/iu.test(file.name));
        const manifest = selected.find(file => /\.json$/iu.test(file.name));
        setInvalid(selected.length !== 2 || !glb || !manifest);
        if (selected.length === 2 && glb && manifest) {
          props.onReady(false);
          props.onFiles({ glb, manifest });
        }
      }}/>
    </label>
    {invalid && <p className="inline-alert" role="alert">{t('replay-3d-invalid', 'The map files or calibration are invalid or exceed the scene limits.')}</p>}
    {props.files && <LoadedScene {...props} files={props.files}/>}
  </section>;
}

type LoadState = { files: LocalSceneFiles; attempt: number } & (
  { status: 'ready'; manifest: MapManifest } | { status: 'error'; reason: SceneFailure }
);

function LoadedScene({ files, metadata, round, tick, selectedPlayerId, match, onReady }: Props & { files: LocalSceneFiles }) {
  const { t } = useTranslation('match');
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<LoadState | null>(null);
  const [follow, setFollow] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const renderer = useRef<ReturnType<typeof createReplayRenderer> | null>(null);
  const binding = useMemo(() => boundReplayRound(match, round), [match, round]);
  const current = state?.files === files && state.attempt === attempt ? state : null;

  useEffect(() => {
    const lifecycle = new AbortController();
    let assets: Awaited<ReturnType<typeof loadAsset>> | undefined;
    const release = () => {
      renderer.current?.dispose();
      renderer.current = null;
      if (assets) { disposeSceneAssets(assets.roots); assets = undefined; }
    };
    const fail = (reason: SceneFailure) => {
      if (lifecycle.signal.aborted) return;
      release();
      onReady(false);
      setState({ status: 'error', files, attempt, reason });
    };
    void loadAsset(files, lifecycle.signal).then(loaded => {
      if (lifecycle.signal.aborted || !host.current) {
        disposeSceneAssets(loaded.roots);
        return;
      }
      assets = loaded;
      renderer.current = createReplayRenderer(host.current, loaded.model, loaded.manifest.calibration, metadata.players, () => fail('context'));
      setState({ status: 'ready', files, attempt, manifest: loaded.manifest });
      onReady(true);
    }).catch((error: unknown) => fail(error instanceof ReplaySceneError ? error.reason : 'bundle'));
    return () => {
      lifecycle.abort();
      release();
    };
  }, [attempt, files, metadata.players, onReady]);

  useLayoutEffect(() => {
    if (current?.status !== 'ready') return;
    renderer.current?.update(replayStatesAtTick(round, tick, true, true), binding?.sideByTeamId, selectedPlayerId, follow);
  }, [binding, current, follow, round, selectedPlayerId, tick]);

  const loading = current === null;
  const ready = current?.status === 'ready';
  return <>
    {loading && <p className="data-note" role="status">{t('replay-3d-loading', 'Loading the 3D scene…')}</p>}
    {current?.status === 'error' && <div className="inline-alert" role="alert">
      <p>{current.reason === 'context'
        ? t('replay-3d-context', 'WebGL 2 is unavailable or the graphics context was lost.')
        : current.reason === 'secure-origin'
          ? t('replay-3d-secure-origin', 'Open this replay on localhost or HTTPS to verify the local map files.')
          : t('replay-3d-invalid', 'The map files or calibration are invalid or exceed the scene limits.')}</p>
      <button type="button" className="button secondary" onClick={() => setAttempt(value => value + 1)}>{t('retry', 'Try again')}</button>
    </div>}
    <div className="replay-3d-canvas" ref={host} hidden={!ready} role="img"
      aria-label={t('replay-3d-view', '3D reconstruction')} aria-busy={loading}/>
    {ready && <>
      <div className="replay-3d-camera">
        <button type="button" className="button secondary" aria-pressed={follow && !!selectedPlayerId}
          disabled={!selectedPlayerId} onClick={() => setFollow(value => !value)}>{t('replay-3d-follow', 'Follow player')}</button>
        <button type="button" className="button secondary" onClick={() => {
          setFollow(false);
          renderer.current?.overview();
        }}>{t('replay-3d-overview', 'Reset camera')}</button>
        <bdi>{current.manifest.revision}</bdi>
      </div>
      <p className="data-note">{t('replay-3d-camera-help', 'Drag to orbit, scroll to zoom, and right-drag to pan.')}</p>
      {!current.manifest.verifiedDemoSha256.includes(round.binding.fileSha256) &&
        <p className="data-note">{t('replay-3d-revision', 'This map revision has not been verified for this demo.')}</p>}
    </>}
  </>;
}
