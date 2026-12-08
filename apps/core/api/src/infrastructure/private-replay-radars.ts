import { readFileSync, statSync } from 'node:fs';
import { replayRadarCalibrationSchema, type ReplayRadarCalibration } from '@who-ruined/contracts';

export function loadPrivateRadars(): Readonly<Record<string, ReplayRadarCalibration>> {
  const file = process.env.WRC_PRIVATE_RADAR_CATALOG;
  if (!file) return {};
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > 128 * 1024) throw new Error();
    const rows = replayRadarCalibrationSchema.array().max(128).parse(JSON.parse(readFileSync(file, 'utf8')));
    if (new Set(rows.map(r => r.map)).size !== rows.length) throw new Error();
    return Object.fromEntries(rows.map(row => [row.map,row]));
  } catch {
    console.warn('Private replay radar catalogue unavailable.');
    return {};
  }
}
