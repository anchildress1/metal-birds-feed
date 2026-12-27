import { collapseWsOrNull, fixedWingByEngines } from './common.js';

// AESA writes sentinels for absent values: "NO DISPONIBLE"/"N/A" (serial), "NO TIENE" (no engine),
// "DESCONOCIDO" (engine model). The PDF wraps "NO DISPONIBLE" across two lines, so whitespace
// collapses before the sentinel test.
const ES_AESA_SENTINELS = new Set(['NO DISPONIBLE', 'N/A', 'NO TIENE', 'DESCONOCIDO']);

export const esAesaDetailOrNull = (value: string): string | null => {
  const v = collapseWsOrNull(value);
  if (v === null || ES_AESA_SENTINELS.has(v.toUpperCase())) return null;
  return v;
};

// Preserves the certification tier the `airframe_type` enum flattens away: the optional "ULM - " /
// "AFI - " prefix becomes an English qualifier, its absence meaning standard type-certificated. The
// wrapped PLANEADOR/MOTOPLANEADOR cell collapses first.
export const esAesaClassEn = (value: string): string | null => {
  const raw = value.replace(/\s+/g, ' ').trim().toUpperCase();
  if (raw.length === 0) return null;
  let prefix = '';
  if (/^ULM\s*-\s*/.test(raw)) prefix = 'ultralight';
  else if (/^AFI\s*-\s*/.test(raw)) prefix = 'amateur-built';
  const base = raw.replace(/^(?:ULM|AFI)\s*-\s*/, '');
  let type: string | null = null;
  if (base.startsWith('HELICOPTERO')) type = 'helicopter (VTOL)';
  else if (base.startsWith('GLOBO')) type = 'balloon';
  else if (base.startsWith('PLANEADOR')) type = 'glider / motor-glider';
  else if (base.startsWith('AUTOGIRO')) type = 'gyroplane';
  else if (base.startsWith('PENDULAR')) type = 'weight-shift';
  else if (base.startsWith('AVION')) type = 'airplane';
  if (type === null) return null;
  return prefix ? `${prefix} ${type}` : type;
};

// Clase carries an optional certification prefix ("ULM - ", "AFI - "), stripped for typing and
// preserved verbatim in airworthiness_class. A motor-glider types as glider (the wrapped-cell
// newline collapses first). AVION needs a positive engine count, else null rather than a guess.
export const esAesaAirframe = (values: string[]): string | null => {
  const raw = (values[0] ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
  if (raw.length === 0) return null;
  const base = raw.replace(/^(?:ULM|AFI)\s*-\s*/, '');
  if (base.startsWith('HELICOPTERO')) return 'rotorcraft';
  if (base.startsWith('GLOBO')) return 'balloon';
  if (base.startsWith('PLANEADOR')) return 'glider';
  if (base.startsWith('AUTOGIRO')) return 'gyroplane';
  if (base.startsWith('PENDULAR')) return 'weight-shift';
  if (base.startsWith('AVION')) {
    return fixedWingByEngines(values[1] ?? '');
  }
  return null;
};
