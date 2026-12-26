import { fixedWingByEngines } from './common.js';

// CASA's `Mark` carries only the suffix; the registration prepends "VH-".
export const casaFullRegistration = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (v.length === 0) return null;
  return `VH-${v}`;
};

// CASA writes sentinel strings for uninstalled engines; null them so gliders/balloons don't surface
// fake engine text.
export const casaEngineDetailOrNull = (value: string): string | null => {
  const v = value.trim();
  if (v.length === 0 || v === 'AIRCRAFT NOT FITTED WITH ENGINE' || v === 'NOT APPLICABLE') {
    return null;
  }
  return v;
};

// A motor-glider types as glider (structurally a glider with auxiliary power); Airship -> blimp is
// the closest enum match. A non-numeric or zero engnum returns null rather than a guess. The
// "RPA - *" configuration suffix is not structural for the canonical enum.
export const casaAirframe = (values: string[]): string | null => {
  const airframe = values[0]?.trim() ?? '';
  const engnumRaw = values[1]?.trim() ?? '';

  if (airframe === 'Glider' || airframe === 'Motor-Glider') return 'glider';
  if (airframe === 'Manned Free Balloon') return 'balloon';
  if (airframe === 'Airship') return 'blimp';
  if (airframe === 'Rotorcraft') return 'rotorcraft';
  if (airframe.startsWith('RPA - ')) return 'uav';
  if (airframe === 'Power Driven Aeroplane') {
    return fixedWingByEngines(engnumRaw);
  }
  return null;
};
