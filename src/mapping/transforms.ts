import type {
  ScalarTransformName,
  ArrayTransformName,
  CompoundTransformName,
} from '../config/types.js';
import {
  trim,
  trimOrNull,
  naOrNull,
  lowercase,
  intOrNull,
  floatOrNull,
  positiveFloatOrNull,
  dateYyyymmddOrNull,
  dateYyyySlashOrNull,
  dateDdSlashOrNull,
  dateDmmmyyOrNull,
  dateMonthDYyyyOrNull,
  isoDateOnlyOrNull,
  isoYearOrNull,
  firstLineOrNull,
  collapseWsOrNull,
  excelSerialYearOrNull,
  mphToKtasOrNull,
  lbsToKgOrNull,
  binaryToHexOrNull,
  dateDdDotOrNull,
  lastCommaSegmentOrNull,
  joinWsOrNull,
  joinCommaOrNull,
  joinLinesOrNull,
} from './transforms/common.js';
import {
  casaFullRegistration,
  casaEngineDetailOrNull,
  casaAirframe,
} from './transforms/au-casa.js';
import { bgCaaDateOrNull, bgCaaRegistration } from './transforms/bg-caa.js';
import {
  brRegistration,
  brAirframe,
  brBuildCertification,
  brValidityDateOrNull,
  brPartyName,
  brPartyState,
  brPartyKind,
  brStatus,
} from './transforms/br-anac.js';
import {
  focaHexOrNull,
  focaDateArrayOrNull,
  focaOwnerName,
  focaOwnerState,
  focaOwnerKind,
  focaOwnerCountry,
  focaOperatorName,
  focaOperatorState,
  focaOperatorKind,
  focaOperatorCountry,
  focaOwnerAddress,
  focaOperatorAddress,
} from './transforms/ch-foca.js';
import { clRegistration } from './transforms/cl-dgac.js';
import { eeRegistration } from './transforms/ee-tram.js';
import { esAesaDetailOrNull, esAesaClassEn, esAesaAirframe } from './transforms/es-aesa.js';
import { faaNNumber, faaCertClass, faaCertOps } from './transforms/faa.js';
import {
  hrCcaaRegistration,
  hrCcaaOwnerCountry,
  hrCcaaOwnerKind,
  hrCcaaBuildCertification,
} from './transforms/hr-ccaa.js';
import {
  huKhRegistration,
  huKhDateOrNull,
  huKhPartyKind,
  huKhYearRangeOrNull,
} from './transforms/hu-kh.js';
import { lkCaaslRegistration } from './transforms/lk-caasl.js';
import {
  luDacBuildCertification,
  luDacPartyDetail,
  luDacPartyKind,
  luDacRegistration,
} from './transforms/lu-dac.js';
import { mvIderaParty, mvPartyAddress, mvPartyName } from './transforms/mv-caa.js';
import { nlIltRegistrationOrNull, nlIltAirframe } from './transforms/nl-ilt.js';
import {
  noHexOrNull,
  noOwnerName,
  noOwnerCountry,
  noOwnerKind,
  noAirworthinessClasses,
  noOperatorKind,
  noOwnerAddress,
} from './transforms/no-caa.js';
import { tcFullRegistration, tcAirframe } from './transforms/tc-ca.js';

const SCALAR_HANDLERS: Record<ScalarTransformName, (value: string) => string | null> = {
  trim,
  trim_or_null: trimOrNull,
  na_or_null: naOrNull,
  lowercase,
  int_or_null: intOrNull,
  float_or_null: floatOrNull,
  positive_float_or_null: positiveFloatOrNull,
  date_yyyymmdd_or_null: dateYyyymmddOrNull,
  date_yyyy_slash_or_null: dateYyyySlashOrNull,
  date_dd_slash_or_null: dateDdSlashOrNull,
  date_dmmmyy_or_null: dateDmmmyyOrNull,
  date_month_d_yyyy_or_null: dateMonthDYyyyOrNull,
  iso_date_only_or_null: isoDateOnlyOrNull,
  iso_year_or_null: isoYearOrNull,
  first_line_or_null: firstLineOrNull,
  collapse_ws_or_null: collapseWsOrNull,
  mv_idera_party: mvIderaParty,
  mv_party_address: mvPartyAddress,
  mv_party_name: mvPartyName,
  excel_serial_year_or_null: excelSerialYearOrNull,
  mph_to_ktas_or_null: mphToKtasOrNull,
  lbs_to_kg_or_null: lbsToKgOrNull,
  binary_to_hex_or_null: binaryToHexOrNull,
  faa_n_number: faaNNumber,
  faa_cert_class: faaCertClass,
  tc_full_registration: tcFullRegistration,
  nl_ilt_registration_or_null: nlIltRegistrationOrNull,
  casa_full_registration: casaFullRegistration,
  casa_engine_detail_or_null: casaEngineDetailOrNull,
  br_registration: brRegistration,
  ee_registration: eeRegistration,
  br_airframe: brAirframe,
  br_build_certification: brBuildCertification,
  br_validity_date_or_null: brValidityDateOrNull,
  br_party_name: brPartyName,
  br_party_state: brPartyState,
  br_party_kind: brPartyKind,
  es_aesa_detail_or_null: esAesaDetailOrNull,
  es_aesa_class_en: esAesaClassEn,
  foca_hex_or_null: focaHexOrNull,
  foca_date_array_or_null: focaDateArrayOrNull,
  foca_owner_name: focaOwnerName,
  foca_owner_state: focaOwnerState,
  foca_owner_kind: focaOwnerKind,
  foca_owner_country: focaOwnerCountry,
  foca_operator_name: focaOperatorName,
  foca_operator_state: focaOperatorState,
  foca_operator_kind: focaOperatorKind,
  foca_operator_country: focaOperatorCountry,
  date_dd_dot_or_null: dateDdDotOrNull,
  no_hex_or_null: noHexOrNull,
  no_owner_name: noOwnerName,
  no_owner_country: noOwnerCountry,
  no_owner_kind: noOwnerKind,
  cl_registration: clRegistration,
  last_comma_segment_or_null: lastCommaSegmentOrNull,
  hr_ccaa_registration: hrCcaaRegistration,
  hr_ccaa_owner_country: hrCcaaOwnerCountry,
  hr_ccaa_owner_kind: hrCcaaOwnerKind,
  hr_ccaa_build_certification: hrCcaaBuildCertification,
  hu_kh_registration: huKhRegistration,
  hu_kh_date_or_null: huKhDateOrNull,
  hu_kh_party_kind: huKhPartyKind,
  hu_kh_year_range_or_null: huKhYearRangeOrNull,
  lk_caasl_registration: lkCaaslRegistration,
  lu_dac_registration: luDacRegistration,
  lu_dac_party_detail: luDacPartyDetail,
  lu_dac_party_kind: luDacPartyKind,
  lu_dac_build_certification: luDacBuildCertification,
  foca_owner_address: focaOwnerAddress,
  foca_operator_address: focaOperatorAddress,
  no_owner_address: noOwnerAddress,
  bg_caa_registration: bgCaaRegistration,
  bg_caa_date_or_null: bgCaaDateOrNull,
};

export const applyScalar = (name: ScalarTransformName, value: string): string | null =>
  SCALAR_HANDLERS[name](value);

// A date column is the one place a format change nulls every row with no lookup to notice it, so
// the engine counts a null from these on a non-blank cell as a rejection for its drift guard.
export const DATE_TRANSFORMS: ReadonlySet<ScalarTransformName> = new Set<ScalarTransformName>([
  'date_yyyymmdd_or_null',
  'date_yyyy_slash_or_null',
  'date_dd_slash_or_null',
  'br_validity_date_or_null',
  'date_dmmmyy_or_null',
  'date_month_d_yyyy_or_null',
  'date_dd_dot_or_null',
  'iso_date_only_or_null',
  'iso_year_or_null',
  'excel_serial_year_or_null',
  'foca_date_array_or_null',
  'hu_kh_date_or_null',
  'bg_caa_date_or_null',
]);

const ARRAY_HANDLERS: Record<ArrayTransformName, (value: string) => string[]> = {
  faa_cert_ops: faaCertOps,
  no_airworthiness_classes: noAirworthinessClasses,
};

export const applyArray = (name: ArrayTransformName, value: string): string[] =>
  ARRAY_HANDLERS[name](value);

const COMPOUND_HANDLERS: Record<CompoundTransformName, (values: string[]) => string | null> = {
  tc_airframe: tcAirframe,
  nl_ilt_airframe: nlIltAirframe,
  casa_airframe: casaAirframe,
  es_aesa_airframe: esAesaAirframe,
  no_operator_kind: noOperatorKind,
  br_status: brStatus,
  join_ws_or_null: joinWsOrNull,
  join_comma_or_null: joinCommaOrNull,
  join_lines_or_null: joinLinesOrNull,
};

export const applyCompound = (name: CompoundTransformName, values: string[]): string | null =>
  COMPOUND_HANDLERS[name](values);
