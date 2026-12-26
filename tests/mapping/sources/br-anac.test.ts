import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSourceConfig } from '../../../src/config/loader.js';
import type { EngineStats } from '../../../src/mapping/engine.js';
import type { Aircraft } from '../../../src/schema.js';
import { mapRows } from '../../../src/mapping/engine.js';

const BR_FIXTURES = resolve(import.meta.dirname, '..', '..', '..', 'fixtures', 'br-anac');

const BR_CONFIG_PATH = resolve(import.meta.dirname, '..', '..', '..', 'sources', 'br-anac.yaml');

function brBuffer(filename: string): Buffer {
  return readFileSync(resolve(BR_FIXTURES, 'input', filename));
}

let brRecords: Map<string, Aircraft>;

let brStats: EngineStats;

beforeAll(async () => {
  const config = loadSourceConfig(BR_CONFIG_PATH);
  const files = new Map([['aircraft', brBuffer('dados_aeronaves.csv')]]);
  const result = await mapRows(config, files);
  brRecords = result.records;
  brStats = result.stats;
});

describe('BR-ANAC fixture mapping', () => {
  // A compound of two cells leaves no single one to keep; both already land verbatim elsewhere.
  it('leaves status_source_text null for the compound status', () => {
    expect([...brRecords.values()].every((r) => r.status_source_text === null)).toBe(true);
  });

  it('maps all 11 fixture rows with no failures (banner skipped, PRALL collapsed)', () => {
    expect(brStats).toEqual({ total: 11, ok: 10, failed: 0, skipped: 0, duplicateSkipped: 0 });
    expect(brRecords.size).toBe(10);
  });

  // The file publishes some marks twice, differing only inside a party cell.
  describe('a mark published twice', () => {
    const [banner, header, row] = brBuffer('dados_aeronaves.csv').toString('utf8').split('\n');
    const mapTwin = async (twin: string, reversed = false) => {
      const pair = reversed ? [twin, row] : [row, twin];
      const { records, stats } = await mapRows(
        loadSourceConfig(BR_CONFIG_PATH),
        new Map([['aircraft', Buffer.from([banner, header, ...pair].join('\n'))]])
      );
      return { record: records.get('PPJPG'), stats };
    };
    const edit = (from: string | RegExp, to: string): string => {
      const twin = row.replace(from, to);
      expect(twin).not.toBe(row);
      return twin;
    };

    it('keeps both operator cells', async () => {
      const { record, stats } = await mapTwin(edit('""SAE"":""N""', '""SAE"":""S""'));
      expect(stats.failed).toBe(0);
      expect(record?.operator.detail?.split('\n')).toHaveLength(2);
    });

    it.each([false, true])('keeps both owner cells and the stated UF (reversed: %s)', async (r) => {
      const { record, stats } = await mapTwin(edit('""MT""', '""Indisponível""'), r);
      expect(stats.failed).toBe(0);
      expect(record?.owner.detail?.split('\n')).toHaveLength(2);
      expect(record?.owner.state).toBe('MT');
    });

    it('fails when the copies conflict on another field', async () => {
      const { stats } = await mapTwin(edit('""MT""', '""SP""'));
      expect(stats.failed).toBe(1);
    });
  });

  describe('PPJPG — single-engine piston, individual owner, valid', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = brRecords.get('PPJPG')!;
    });
    it('hyphenates the registration mark', () => expect(r.registration).toBe('PP-JPG'));
    it('uses the bare mark as source_id', () => expect(r.source_id).toBe('PPJPG'));
    it('is valid (no cancellation date)', () => expect(r.status).toBe('valid'));
    it('classifies a landplane single as fixed-wing-single-engine', () =>
      expect(r.airframe_type).toBe('fixed-wing-single-engine'));
    it('maps MOTOR CONVENCIONAL to reciprocating', () =>
      expect(r.engine.type).toBe('reciprocating'));
    it('derives individual from a masked CPF', () => {
      expect(r.owner.kind).toBe('individual');
      expect(r.owner.name).toBe('JONAS GONCALVES');
      expect(r.owner.state).toBe('MT');
      expect(r.owner.country).toBe('BR');
    });
    it('parses the DT_MATRICULA ISO datetime to a plain date', () =>
      expect(r.certification_date).toBe('2012-03-29'));
    it('parses the DDMMYYYY airworthiness validity into expiration_date', () =>
      expect(r.expiration_date).toBe('2026-08-18'));
  });

  describe('PPACP — twin turbofan, corporate owner, transport category', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = brRecords.get('PPACP')!;
    });
    it('classifies a twin landplane as fixed-wing-multi-engine', () =>
      expect(r.airframe_type).toBe('fixed-wing-multi-engine'));
    it('maps MOTOR JATO/TURBOFAN to turbo-fan', () => expect(r.engine.type).toBe('turbo-fan'));
    it('maps TRANSPORTE to the standard category', () => expect(r.category).toBe('standard'));
    it('derives corporation from a 14-digit CNPJ', () => expect(r.owner.kind).toBe('corporation'));
  });

  describe('PPADZ — cancelled registration', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = brRecords.get('PPADZ')!;
    });
    it('is cancelled when DT_CANC is present', () => expect(r.status).toBe('cancelled'));
    it('records the cancellation date as last_action_date', () =>
      expect(r.last_action_date).toBe('2025-11-19'));
    it('captures weight and capacity into the extended schema fields', () => {
      expect(r.max_takeoff_weight_kg).toBe(46992);
      expect(r.seats).toBe(20);
      expect(r.max_passengers).toBe(16);
      expect(r.min_crew).toBe(2);
    });
    it('preserves cancellation reason, lien status, and CVA review date', () => {
      expect(r.cancellation_reason).toBe('AERONAVE EXPORTADA');
      expect(r.lien_status).toBe('MATRICULA CANCELADA');
      expect(r.airworthiness_review_date).toBe('2026-02-18');
    });
    // br-anac declares no *_source_text mapping, so each companion mirrors its primary. This record
    // carries all three populated — a mirror regressing to null passes trivially against null ones.
    it('mirrors each primary into *_source_text when the config declares no override', () => {
      expect(r.cancellation_reason_source_text).toBe('AERONAVE EXPORTADA');
      expect(r.lien_status_source_text).toBe('MATRICULA CANCELADA');
      expect(r.operational_classes_source_text).toEqual(['PRIVADA']);
    });
  });

  describe('PPJCR — three-way co-ownership', () => {
    it('flags the owner kind as co-owner', () =>
      expect(brRecords.get('PPJCR')?.owner.kind).toBe('co-owner'));
    it('keeps the primary owner name', () =>
      expect(brRecords.get('PPJCR')?.owner.name).toBe('SERGIO MURILO LEANDRO COSTA'));
  });

  it('keeps every co-owner with its identifier in owner.detail', () => {
    const detail = brRecords.get('PPJCR')!.owner.detail!;
    expect(JSON.parse(detail)).toHaveLength(3);
    expect(detail).toContain('DOCUMENTO');
  });

  describe('PPAPA — helicopter, undisclosed operator', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = brRecords.get('PPAPA')!;
    });
    it('classifies a helicopter class as rotorcraft', () =>
      expect(r.airframe_type).toBe('rotorcraft'));
    it('maps MOTOR TURBOEIXO to turbo-shaft', () => expect(r.engine.type).toBe('turbo-shaft'));
    it('records the owner but nulls the Indisponível operator entirely', () => {
      expect(r.owner.name).toBe('HBR AVIACAO S.A');
      expect(r.operator).toEqual({
        name: null,
        kind: null,
        state: null,
        country: 'BR',
        address: null,
        detail: '[{"NOME":"Indisponível","DOCUMENTO":"Indisponível","UF":"Indisponível"}]',
        county: null,
        region: null,
      });
    });
    it('leaves dates and unpublished capacity fields null', () => {
      expect(r.certification_date).toBeNull();
      expect(r.expiration_date).toBeNull();
      expect(r.seats).toBeNull();
      expect(r.min_crew).toBeNull();
    });
  });

  describe('PPFAL — unpowered (glider), cancelled', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = brRecords.get('PPFAL')!;
    });
    it('classifies an unpowered landplane (L00) as glider', () =>
      expect(r.airframe_type).toBe('glider'));
    it('maps SEM MOTOR to engine type none', () => expect(r.engine.type).toBe('none'));
    it('reads the legacy 6-digit validity date', () =>
      expect(r.expiration_date).toBe('1996-09-30'));
    it('distinguishes owner from operator', () => {
      expect(r.owner.name).toBe('GOVERNO FEDERAL ANAC');
      expect(r.operator.name).toBe('AEROCLUBE DE RIBEIRAO PRETO');
    });
  });

  describe('PRAFV — drone (RPA)', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = brRecords.get('PRAFV')!;
    });
    it('maps the RPA class to the uav airframe type', () => expect(r.airframe_type).toBe('uav'));
    it('maps DRONE to engine type other', () => expect(r.engine.type).toBe('other'));
  });

  describe('PPASW — single turboprop, restricted category', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = brRecords.get('PPASW')!;
    });
    it('maps MOTOR TURBOHELICE to turbo-prop', () => expect(r.engine.type).toBe('turbo-prop'));
    it('maps RESTRITA to the restricted category', () => expect(r.category).toBe('restricted'));
  });

  describe('PPACK — UTF-8 accented owner name round-trip', () => {
    it('preserves Brazilian Portuguese diacritics', () =>
      expect(brRecords.get('PPACK')?.owner.name).toBe('HANGAR ONE SERVIÇOS AERONÁUTICOS LTDA.'));
  });

  describe('PPACK — interdiction code is preserved, never folded into status', () => {
    let r: Aircraft;
    beforeAll(() => {
      r = brRecords.get('PPACK')!;
    });
    it('preserves the raw interdiction code verbatim', () =>
      expect(r.interdiction_code).toBe('C8'));
    it('keeps status valid: an interdiction code on a lien-free active aircraft is not restricted', () => {
      expect(r.lien_status).toBe('NENHUM GRAVAME REGISTRADO');
      expect(r.status).toBe('valid');
    });
  });

  describe('CD_INTERDICAO drives status where DT_CANC cannot', () => {
    it('maps a reserved mark to reserved, not valid', () => {
      expect(brRecords.get('PPAPA')?.status).toBe('reserved');
      expect(brRecords.get('PRAFV')?.status).toBe('reserved');
    });
    it('keeps a normal-situation mark valid', () => {
      expect(brRecords.get('PPJPG')?.status).toBe('valid');
    });
    it('keeps a CofA-suspended/cancelled mark valid — the registration is still live', () => {
      expect(brRecords.get('PPACK')?.status).toBe('valid');
    });
    it('still reads a populated DT_CANC as cancelled', () => {
      expect(brRecords.get('PPADZ')?.status).toBe('cancelled');
      expect(brRecords.get('PPFAL')?.status).toBe('cancelled');
    });
  });

  describe('PRALL — duplicated mark whose only difference is the situation code', () => {
    it('collapses to a single record', () => {
      expect([...brRecords.values()].filter((r) => r.registration === 'PR-ALL')).toHaveLength(1);
    });
    it('keeps the row stating a real restriction over the one stating none', () =>
      expect(brRecords.get('PRALL')?.interdiction_code).toBe('S8'));
  });

  it('every Brazil record carries country=BR and no Mode-S hex', () => {
    for (const r of brRecords.values()) {
      expect(r.country).toBe('BR');
      expect(r.owner.country).toBe('BR');
      expect(r.icao_hex).toBeNull();
    }
  });
});
