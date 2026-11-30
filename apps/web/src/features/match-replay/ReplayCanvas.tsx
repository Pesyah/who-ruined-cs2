import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Skeleton } from '../../shared/ui/Skeleton.js';
import type { MatchData, ReplayMetadata, ReplayRadarCalibration, ReplayRadarLayer, ReplayRoundArtifact, ReplayRoundVisuals } from '@who-ruined/contracts';
import { isOnRadarLayer, replayStatesAtTick, worldToRadar } from './geometry.js';
import type { TacticalMark } from './tactical-events.js';
import { projectGrenadeVisuals, replayPlayerEvidence } from './visual-evidence.js';
import { drawEquipmentChip, drawGrenadeVisuals, drawPlayerDot, type ChipBounds } from './draw-replay-visuals.js';

function pointerOnCanvas(canvas: HTMLCanvasElement, clientX: number, clientY: number) {
  const bounds = canvas.getBoundingClientRect();
  return { x: (clientX - bounds.left) / bounds.width, y: (clientY - bounds.top) / bounds.height };
}

export function ReplayCanvas({ metadata, calibration, layer, round, tick, selectedPlayerId, onSelect, interpolate, label, marks, playerEvidence, visuals, showTactical, showGear }: {
  metadata: ReplayMetadata;
  calibration: ReplayRadarCalibration;
  layer: ReplayRadarLayer;
  round: ReplayRoundArtifact;
  tick: number;
  selectedPlayerId: string | null;
  onSelect: (playerId: string) => void;
  interpolate: boolean;
  label: string;
  marks?: readonly TacticalMark[];
  playerEvidence?: MatchData | undefined;
  visuals?: ReplayRoundVisuals | null;
  showTactical?: boolean;
  showGear?: boolean;
}) {
  const { t } = useTranslation('match');
  const [attempt, setAttempt] = useState(0);
  const [asset, setAsset] = useState<{ url: string; image: HTMLImageElement | null; failed: boolean } | null>(null);
  const image = asset?.url === layer.imageUrl ? asset.image : null;
  const failed = asset?.url === layer.imageUrl && asset.failed;
  useEffect(() => {
    let cancelled = false;
    const bitmap = new Image();
    setAsset(null);
    bitmap.onload = () => {
      if (cancelled) return;
      const valid = bitmap.naturalWidth === bitmap.naturalHeight && [1024, 2048].includes(bitmap.naturalWidth);
      setAsset({ url: layer.imageUrl, image: valid ? bitmap : null, failed: !valid });
    };
    bitmap.onerror = () => { if (!cancelled) setAsset({ url: layer.imageUrl, image: null, failed: true }); };
    bitmap.src = layer.imageUrl;
    return () => { cancelled = true; bitmap.onload = null; bitmap.onerror = null; };
  }, [attempt, layer.imageUrl]);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasSize, setCanvasSize] = useState(0);
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
  const evidence = useMemo(() => replayPlayerEvidence(playerEvidence, round, metadata.players, visuals ?? null), [playerEvidence, round, metadata.players, visuals]);
  const projection = useMemo(() => projectGrenadeVisuals(visuals?.flights ?? [], evidence.effects, calibration, layer), [visuals, evidence, calibration, layer]);
  const teamIndex = useMemo(() => new Map(metadata.teams.map((team, index) => [team.id, index])), [metadata.teams]);
  const points = useMemo(() => replayStatesAtTick(round, tick, interpolate).flatMap(state => {
    if (state.x === null || state.y === null || !isOnRadarLayer(state.z, layer, calibration.layers.length > 1)) return [];
    const player = metadata.players[state.playerIndex];
    if (!player) return [];
    const point = worldToRadar(calibration, state.x, state.y);
    if (point.x < -.05 || point.x > 1.05 || point.y < -.05 || point.y > 1.05) return [];
    return [{ state, player, point }];
  }), [calibration, interpolate, layer, metadata.players, round, tick]);
  function nearestPlayer(at: { x: number; y: number }) {
    let nearest: (typeof points)[number] | null = null;
    let radius = 16 / (canvasSize || 280);
    for (const candidate of points) {
      const distance = Math.hypot(candidate.point.x - at.x, candidate.point.y - at.y);
      if (distance >= radius) continue;
      nearest = candidate;
      radius = distance;
    }
    return nearest;
  }
  const hovered = pointer && image ? nearestPlayer(pointer) : null;
  useEffect(() => { setPointer(null); }, [round, layer.id]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const update = () => setCanvasSize(Math.max(1, Math.floor(canvas.getBoundingClientRect().width)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);
  // Paint fractional playback positions before the browser presents this frame.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    const draw = () => {
      const cssSize = canvasSize || 280;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const pixels = Math.floor(cssSize * ratio);
      if (canvas.width !== pixels || canvas.height !== pixels) { canvas.width = pixels; canvas.height = pixels; }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.fillStyle = '#100d0b';
      context.fillRect(0, 0, cssSize, cssSize);
      context.drawImage(image, 0, 0, cssSize, cssSize);
      const theme = getComputedStyle(canvas);
      const overlays = showTactical ? drawGrenadeVisuals(context, projection, marks ?? [], tick, round.tickRate, cssSize,
        window.matchMedia('(prefers-reduced-motion: reduce)').matches) : [];
      const teamColors = [theme.getPropertyValue('--team-a').trim(), theme.getPropertyValue('--team-b').trim()];
      const displayed = points.map(({ state, player, point }) => ({
        state, player, center: { x: point.x * cssSize, y: point.y * cssSize }, equipment: evidence.playerAt(state.playerIndex, tick),
      }));
      const boxes: ChipBounds[] = displayed.map(({ center }) => ({ x: center.x - 9, y: center.y - 9, w: 18, h: 18 }));
      for (const { state, player, center, equipment } of displayed) {
        const { x, y } = center;
        const selected = player.id === selectedPlayerId;
        const color = teamColors[teamIndex.get(player.teamId) ?? -1] ?? theme.getPropertyValue('--text-2').trim();
        if (state.yaw !== null && state.alive) {
          const angle = -state.yaw * Math.PI / 180;
          context.beginPath(); context.moveTo(x, y); context.lineTo(x + Math.cos(angle) * (selected ? 28 : 21), y + Math.sin(angle) * (selected ? 28 : 21));
          context.strokeStyle = color; context.globalAlpha = .72; context.lineWidth = selected ? 3 : 2; context.stroke(); context.globalAlpha = 1;
        }
        drawPlayerDot(context, center, color, state.alive, selected, equipment.hp, showTactical ? equipment.blindRatio : 0, overlays);
        if (!state.alive) {
          context.beginPath(); context.moveTo(x - 4, y - 4); context.lineTo(x + 4, y + 4); context.moveTo(x + 4, y - 4); context.lineTo(x - 4, y + 4);
          context.strokeStyle = '#d8cec3'; context.lineWidth = 1.5; context.stroke();
        }
      }
      const selected = displayed.find(({ player }) => player.id === selectedPlayerId);
      if (selected) {
          const { x, y } = selected.center;
          const { player } = selected;
          context.font = '600 12px Inter, sans-serif'; context.textAlign = 'center'; context.textBaseline = 'bottom';
          const width = Math.min(cssSize - 8, context.measureText(player.displayName).width + 12);
          const labelX = Math.max(width / 2 + 4, Math.min(cssSize - width / 2 - 4, x));
          const labelY = Math.max(20, y - 16);
          context.fillStyle = 'rgba(10, 8, 7, .86)'; context.fillRect(labelX - width / 2, labelY - 15, width, 18);
          context.fillStyle = '#fff4e6'; context.fillText(player.displayName, labelX, labelY, width - 12);
          boxes.push({ x: labelX - width / 2, y: labelY - 15, w: width, h: 18 });
      }
      if (showGear) {
        if (selected?.state.alive) drawEquipmentChip(context, selected.center, selected.equipment, boxes, cssSize, true);
        for (const item of displayed) {
          if (item.state.alive && item !== selected) drawEquipmentChip(context, item.center, item.equipment, boxes, cssSize, false);
        }
      }
    };
    draw();
  }, [canvasSize, evidence, image, marks, points, projection, round.tickRate, selectedPlayerId, showGear, showTactical, teamIndex, tick]);
  return <div className="replay-map-surface" aria-busy={!image && !failed}>
    <canvas ref={canvasRef} className={hovered ? 'replay-canvas has-hovered-player' : 'replay-canvas'} role="img" aria-label={label}
      style={{ visibility: image ? 'visible' : 'hidden' }}
      onPointerMove={event => setPointer(pointerOnCanvas(event.currentTarget, event.clientX, event.clientY))}
      onPointerLeave={() => setPointer(null)} onPointerCancel={() => setPointer(null)}
      onClick={event => {
        if (!image) return;
        const player = nearestPlayer(pointerOnCanvas(event.currentTarget, event.clientX, event.clientY));
        if (player) onSelect(player.player.id);
      }}/>
    {hovered && <div className="replay-player-tooltip" role="tooltip" style={{ left: `${Math.max(25, Math.min(75, hovered.point.x * 100))}%`, top: `${Math.max(2, Math.min(85, hovered.point.y * 100 + 4))}%` }}><bdi>{hovered.player.displayName}</bdi></div>}
    {!image && <div className="replay-map-placeholder" role="status">{failed ? <><p>{t('replay-map-load-error', 'Could not load the map image.')}</p><button type="button" className="button secondary" onClick={() => setAttempt(value => value + 1)}>{t('retry', 'Try again')}</button></> : <><Skeleton className="replay-skeleton"/><span>{t('replay-loading', 'Loading 2D reconstruction…')}</span></>}</div>}
  </div>;
}

