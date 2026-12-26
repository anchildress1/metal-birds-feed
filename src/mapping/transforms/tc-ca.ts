import { fixedWingByEngines } from './common.js';

export const tcFullRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (v.length === 0) return null;
  // 3-char marks are pre-1973 (CF-XXX), 4-char modern (C-XXXX); any other length is not a Canadian
  // mark and prefixing it would invent a registration.
  if (v.length === 3) return `CF-${v}`;
  return v.length === 4 ? `C-${v}` : null;
};

export const tcAirframe = (values: string[]): string | null => {
  const category = values[0]?.trim() ?? '';
  if (category === 'Helicopter') return 'rotorcraft';
  if (category === 'Glider') return 'glider';
  if (category === 'Balloon') return 'balloon';
  if (category === 'Gyroplane') return 'gyroplane';
  if (category !== 'Aeroplane') return null;
  return fixedWingByEngines(values[1] ?? '');
};
