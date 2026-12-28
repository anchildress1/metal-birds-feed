import { z } from 'zod';

export const OwnerKindSchema = z.enum([
  'individual',
  'partnership',
  'corporation',
  'co-owner',
  'government',
  'llc',
  'non-citizen-corporation',
  'non-citizen-co-owner',
  'other',
]);

export const AircraftStatusSchema = z.enum([
  'valid',
  'invalid',
  'expired',
  'cancelled',
  'restricted',
  // A mark held against a future registration, with no airframe behind it. Needs its own value
  // because `other` reaches the served feed and TKA Lithuania fills a reserved row's type column with
  // the intended model, so `other` answered a tail-number lookup with an aircraft that does not exist.
  // `toFeedRows` excludes it.
  'reserved',
  // The register publishes no status, so standing is not stated. Distinct from null (a blank cell on
  // a register that does publish one, excluded from the feed): mapping a whole register to null would
  // vanish it, and to `valid` would infer what it never says.
  'unknown',
  'other',
]);

export const AirframeTypeSchema = z.enum([
  'glider',
  'balloon',
  'blimp',
  'fixed-wing',
  'fixed-wing-single-engine',
  'fixed-wing-multi-engine',
  'rotorcraft',
  'weight-shift',
  'powered-parachute',
  'gyroplane',
  'hybrid-lift',
  // A different axis from the structural values (a drone is itself a rotorcraft or fixed-wing), but
  // registers publishing it say only "RPA" with no structure to place it on; recording the stated
  // fact beats nulling it.
  'uav',
  'other',
]);

export const EngineTypeSchema = z.enum([
  'none',
  'reciprocating',
  'turbo-prop',
  'turbo-shaft',
  'turbo-jet',
  'turbo-fan',
  'ramjet',
  '2-cycle',
  '4-cycle',
  'unknown',
  'electric',
  'rotary',
  'other',
]);

// Restricted, primary, multiple, special-flight-permit, and light-sport are distinct classes with
// distinct operating consequences (a crop-duster vs a ferry permit), not shades of `other`, which
// stays for classes outside this set.
export const AircraftCategorySchema = z.enum([
  'standard',
  'limited',
  'restricted',
  'experimental',
  'provisional',
  'primary',
  'multiple',
  'special-flight-permit',
  'light-sport',
  'other',
]);

// Light Sport is a third builder-certification state: the FAA publishes it as its own code
// (ardata.pdf, Builder Certification Code 2).
export const BuildCertificationSchema = z.enum([
  'type-certificated',
  'not-type-certificated',
  'light-sport',
]);

export const OperatingEnvironmentSchema = z.enum(['land', 'sea', 'amphibian']);

export const OwnerSchema = z.object({
  name: z.string().nullable(),
  kind: OwnerKindSchema.nullable(),
  state: z.string().nullable(),
  country: z.string().nullable(),
  // Postal address, joined from parts where the register splits it. The primary party's, or every
  // co-party's where the source merges one row per party. Never served.
  address: z.string().nullable(),
  // Published party data with no field of its own: co-parties, identifiers, trade and care-of names.
  // A structured upstream cell is kept raw; a source merging repeated rows joins the raw cells with
  // its separator. Never served.
  detail: z.string().nullable(),
  // The register's own county and region for the party, code or name, verbatim. Never served.
  county: z.string().nullable(),
  region: z.string().nullable(),
});
export type Owner = z.infer<typeof OwnerSchema>;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be an ISO YYYY-MM-DD date')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
  }, 'must be a real date')
  .nullable();

export const EngineSchema = z.object({
  manufacturer: z.string().nullable(),
  model: z.string().nullable(),
  type: EngineTypeSchema.nullable(),
  count: z.number().int().nonnegative().nullable(),
  horsepower: z.number().nonnegative().nullable(),
  thrust_lbs: z.number().nonnegative().nullable(),
});
export type Engine = z.infer<typeof EngineSchema>;

export const AircraftSchema = z.object({
  source: z.string(),
  source_id: z.string(),
  // Non-blank enforced here so a broken/renamed registration mapping fails each row loudly
  // instead of publishing a fleet of blank marks (row-count and hash guards can't see that).
  // \S also rejects whitespace-only values from padded columns in sources without trim_all.
  registration: z.string().regex(/\S/, 'registration must not be blank'),
  // Consumers index and join on this; the canonical form (6 lowercase hex) is enforced so a malformed
  // value can't silently break lookups.
  icao_hex: z
    .string()
    .regex(/^[0-9a-f]{6}$/, 'icao_hex must be 6 lowercase hex characters')
    .nullable(),
  icao_type_code: z.string().nullable(),
  // Nullable, unlike every other value here: a blank cell means the register stated no status (it
  // could be cancelled or reserved), and coercing it would invent data. toFeedRows excludes null like
  // cancelled and reserved.
  status: AircraftStatusSchema.nullable(),
  // The status cell verbatim, before transform or lookup: the canonical value collapses register
  // states ("Crashed, Invalid", "Not in operation") that this keeps. Null where status is a constant
  // or a compound of several cells, which leave no single cell to keep.
  status_source_text: z.string().nullable(),
  country: z.string(),
  manufacturer: z.string().nullable(),
  model: z.string().nullable(),
  serial_number: z.string().nullable(),
  year_manufactured: z.number().int().nonnegative().nullable(),
  // Verbatim where a register states a span rather than a single year ("1957/58", "1959-61").
  // year_manufactured cannot hold one and nulls, so without this the published year is lost.
  year_manufactured_range: z.string().nullable(),
  airframe_type: AirframeTypeSchema.nullable(),
  category: AircraftCategorySchema.nullable(),
  build_certification: BuildCertificationSchema.nullable(),
  // English-primary. An untranslated value survives here rather than nulling: a translation miss
  // leaves the pre-translation text in place.
  airworthiness_class: z.string().nullable(),
  // Untranslated original — the provenance a licence requiring the source meaning not be distorted
  // relies on (e.g. AESA Spain). Never read back by the pipeline; write-once at parse time.
  airworthiness_class_source_text: z.string().nullable(),
  operating_environment: OperatingEnvironmentSchema.nullable(),
  operational_classes: z.array(z.string()),
  operational_classes_source_text: z.array(z.string()),
  engine: EngineSchema,
  // One undifferentiated string, not maker/model like `engine`: registers publish propellers as free
  // text with no consistent boundary ("Woodcomp SR 200", "Neuform, CR3-V-R2H", "HARTZELL PROPELLER
  // INC., HC-C2YR-IBFP/F7497-2, CH42724B", makers containing commas), so any split rule would invent
  // structure. Never a translation candidate: part numbers and proper nouns.
  propeller: z.string().nullable(),
  // Aerodrome verbatim as the register names it. Never a translation candidate (place names, "Vilniaus
  // oro uostas"). A register's explicit "no base" maps to null at the source config: the schema
  // cannot distinguish it from unknown.
  home_base: z.string().nullable(),
  home_base_address: z.string().nullable(),
  owner: OwnerSchema,
  operator: OwnerSchema,
  // Title-holder / financier, distinct from the registered owner and the operator; modelling it
  // avoids collapsing a lessor into the operator slot (CAA Maldives publishes all three).
  legal_owner: OwnerSchema,
  idera_authorised_party: z.string().nullable(),
  // The whole published cell, the party's address and letter reference included.
  idera_authorised_party_detail: z.string().nullable(),
  // The register's own flag, verbatim (FAA prints Y or blank). Blank is unstated, never "no".
  fractional_ownership: z.string().nullable(),
  // Where the register files the paper entry, as printed (Chile: volume, then leaf).
  filing_reference: z.string().nullable(),
  // The legal instrument the registration rests on, verbatim (Bulgaria: purchase, lease).
  acquisition_basis: z.string().nullable(),
  certification_date: isoDate,
  airworthiness_date: isoDate,
  expiration_date: isoDate,
  last_action_date: isoDate,
  cruise_speed_ktas: z.number().nonnegative().nullable(),
  max_takeoff_weight_kg: z.number().nonnegative().nullable(),
  seats: z.number().int().nonnegative().nullable(),
  max_passengers: z.number().int().nonnegative().nullable(),
  min_crew: z.number().int().nonnegative().nullable(),
  airworthiness_review_date: isoDate,
  cancellation_reason: z.string().nullable(),
  cancellation_reason_source_text: z.string().nullable(),
  lien_status: z.string().nullable(),
  lien_status_source_text: z.string().nullable(),
  // Authoritative restriction code, preserved verbatim — its legend is registry-specific and
  // not published in machine-readable form, so consumers decode it against their own table.
  interdiction_code: z.string().nullable(),
  emergency_transponder: z.string().nullable(),
  remarks: z.string().nullable(),
});
export type Aircraft = z.infer<typeof AircraftSchema>;

// Dotted leaf paths derived from the schema so a rename can't leave a stale allowlist.
// Config-declared paths (merge_duplicates) validate against this at load: an unlisted path is
// stripped by `safeParse` with no diagnostic (a typo'd stamp `operator.knd` leaves the real field
// unset).
export const CANONICAL_PATHS: ReadonlySet<string> = new Set(
  Object.entries(AircraftSchema.shape).flatMap(([key, value]) =>
    value instanceof z.ZodObject ? Object.keys(value.shape).map((sub) => `${key}.${sub}`) : [key]
  )
);
