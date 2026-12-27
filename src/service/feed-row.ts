// Typed feed row shared by the producer (feed.ts) and the service (handler.ts, via SELECT *).
// Type-only with no runtime imports, so the service stays uncoupled from the pipeline.
export interface FeedRow {
  // Null where the register publishes no Mode S address. Those rows exist to be reached by
  // registration_key; `/feed` selects on this column, and SQL `IN` never matches NULL, so they stay
  // invisible to the hex route without a second filter.
  icao_hex: string | null;
  registration: string;
  // Normalized lookup key: uppercase, punctuation stripped. Separate from `registration`, the
  // register's published form (displayed; the AESA licence forbids distorting it). Null when two
  // aircraft normalize to one key: serving either would be wrong rather than incomplete.
  registration_key: string | null;
  icao_type_code: string | null;
  status: string;
  country: string;
  manufacturer: string | null;
  model: string | null;
  serial_number: string | null;
  year_manufactured: number | null;
  airframe_type: string | null;
  category: string | null;
  engine_manufacturer: string | null;
  engine_model: string | null;
  engine_type: string | null;
  engine_count: number | null;
  engine_horsepower: number | null;
  engine_thrust_lbs: number | null;
  seats: number | null;
  max_passengers: number | null;
  cruise_speed_ktas: number | null;
  max_takeoff_weight_kg: number | null;
  owner_name: string | null;
  owner_kind: string | null;
  owner_state: string | null;
  owner_country: string | null;
  operator_name: string | null;
  operator_kind: string | null;
  operator_state: string | null;
  operator_country: string | null;
  cancellation_reason: string | null;
  airworthiness_class: string | null;
  source: string;
  // The update date the register prints, verbatim. Served inside `attribution`, never as a field.
  source_edition: string | null;
}
