import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { clampReplayTick, initialReplayTick, resumeReplayTick, type ReplayRange } from './playback.js';

const interactive = 'input, select, textarea, button, a, summary, [role="button"], [role="link"], [contenteditable]:not([contenteditable="false"])';
const seekSeconds = 5;

export function useReplayPlayback({ startTick, endTick, tickRate }: ReplayRange & { tickRate: number }, focusTick: number | null, speed: number, keyboard: boolean, canPlay = true) {
  const [tick, setTick] = useState(() => initialReplayTick(startTick, endTick, tickRate, focusTick));
  const tickRef = useRef(tick);
  const [playing, setPlaying] = useState(false);
  useLayoutEffect(() => { tickRef.current = tick; }, [tick]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let previous = performance.now();
    let cursor = tickRef.current;
    const advance = (now: number) => {
      const elapsed = Math.min(250, now - previous);
      previous = now;
      cursor = Math.min(endTick, cursor + elapsed / 1000 * tickRate * speed);
      setTick(cursor);
      if (cursor >= endTick) setPlaying(false);
      else frame = requestAnimationFrame(advance);
    };
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [playing, endTick, speed, tickRate]);

  const seek = useCallback((value: number) => {
    setPlaying(false);
    setTick(clampReplayTick(value, startTick, endTick));
  }, [startTick, endTick]);
  const pause = useCallback(() => setPlaying(false), []);
  const toggle = useCallback(() => {
    if (!canPlay) return;
    setTick(value => resumeReplayTick(value, startTick, endTick));
    setPlaying(value => !value);
  }, [canPlay, startTick, endTick]);

  useEffect(() => {
    if (!keyboard) return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || (event.target instanceof Element && event.target.closest(interactive))) return;
      if (event.code === 'Space') {
        event.preventDefault();
        if (event.repeat) return;
        toggle();
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const offset = (event.key === 'ArrowLeft' ? -1 : 1) * seekSeconds * tickRate;
        setPlaying(false);
        setTick(value => clampReplayTick(value + offset, startTick, endTick));
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [endTick, keyboard, startTick, tickRate, toggle]);

  return { tick, playing, seek, toggle, pause };
}
