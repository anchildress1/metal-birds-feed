import { fixedWingByEngines } from './common.js';

// Null for non-PH marks, including the "Information" banner ILT puts in the first data row of the
// .ods; with `allowed_missing_source_id_rows` that bounds the banner without dropping records.
export const nlIltRegistrationOrNull = (value: string): string | null => {
  const v = value.trim().toUpperCase();
  if (v.length === 0) return null;
  if (!/^PH-[A-Z0-9]+$/.test(v)) return null;
  return v;
};

// Engines holds an integer for powered records and "-"/empty otherwise, so a non-positive count
// returns null, as do unrecognized groups. Drones carry a real count and ignore it.
export const nlIltAirframe = (values: string[]): string | null => {
  const group = values[0]?.trim() ?? '';
  const enginesRaw = values[1]?.trim() ?? '';

  if (group === 'Sailplane') return 'glider';
  if (group === 'Balloon') return 'balloon';
  if (group === 'Rotorcraft') return 'rotorcraft';
  if (group === 'Drones') return 'uav';

  if (group === 'Small aeroplane' || group === 'Large aeroplane' || group === 'MLA, MLH') {
    return fixedWingByEngines(enginesRaw);
  }

  return null;
};
