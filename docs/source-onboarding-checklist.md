# Source Onboarding Checklist

Triage worklist for national aircraft registers, derived from the [avcodes.co.uk Official Civil Aircraft Registers list](https://www.avcodes.co.uk/reglinks.asp?type=Official).

- Process: [AGENTS.md](../AGENTS.md) §Source onboarding. Email template: [`agency-permission-request.md`](agency-permission-request.md).
- Posture, correspondence, and notices: [`DATA_LICENSES.md`](../DATA_LICENSES.md).
- Strategy: permission emails go out in English first; translate only replies that arrive in a local language.

## ✅ Done

| Source     | Country       | Note                                   |
| ---------- | ------------- | -------------------------------------- |
| `au-casa`  | Australia     |                                        |
| `bg-caa`   | Bulgaria      | Paused: upstream blocks CI             |
| `br-anac`  | Brazil        |                                        |
| `ch-foca`  | Switzerland   |                                        |
| `cl-dgac`  | Chile         |                                        |
| `ee-tram`  | Estonia       |                                        |
| `es-aesa`  | Spain         |                                        |
| `faa`      | United States |                                        |
| `fj-caaf`  | Fiji          |                                        |
| `ge-gcaa`  | Georgia       |                                        |
| `hr-ccaa`  | Croatia       |                                        |
| `hu-kh`    | Hungary       |                                        |
| `jm-jcaa`  | Jamaica       |                                        |
| `lk-caasl` | Sri Lanka     |                                        |
| `lt-tka`   | Lithuania     | Paused: upstream geoblocks CI          |
| `lu-dac`   | Luxembourg    |                                        |
| `lv-caa`   | Latvia        |                                        |
| `mv-caa`   | Maldives      |                                        |
| `nl-ilt`   | Netherlands   |                                        |
| `no-caa`   | Norway        |                                        |
| `nz-caa`   | New Zealand   | Manual: browser drop via `make ingest` |
| `sg-caas`  | Singapore     |                                        |
| `tc-ca`    | Canada        |                                        |
| `th-caat`  | Thailand      | Manual: browser drop via `make ingest` |
| `tw-caa`   | Taiwan        |                                        |

## 🛠️ Cleared — implementation pending

| Source           | Blocker                                                |
| ---------------- | ------------------------------------------------------ |
| Traficom Finland | Open data has no registration mark, ICAO hex, or owner |
| CAA Oman         | No register dataset published yet                      |

## 🟡 In flight

- All sent agencies, send dates, and reply state: [`DATA_LICENSES.md`](../DATA_LICENSES.md) `## Agency Correspondence`.
- Affirmative reply required (the 30-day fallback does not apply): Algeria, France.

## ❌ Excluded

Denial honored; forks must honor it. Revisit only on an affirmative reply from the agency (no re-contact). Gmail holds the correspondence.

**Denied by the agency**

- Austria (Austro Control): redistribution of the published register not authorized.
- Colombia (UAEAC): redistribution and bulk download denied; consultation in person only.
- Hong Kong (CAD): register not published on the CAD website; revisit if published there or on data.gov.hk under reuse terms.
- Sweden (Transportstyrelsen): asked to be excluded.
- Türkiye (SHGM): asked to be excluded.

**Restrictive terms or no bulk channel**

- Cayman Islands, Guernsey (2-REG), Isle of Man, Jersey, Turks & Caicos, Aruba: commercial offshore registries selling registration, not bulk data.
- Germany (LBA): register statutorily non-public; revisit if German privacy law changes.
- Ghana (GCAA): password-only register; revisit on an explicit open license.
- Israel (CAAI): per-aircraft fee; bulk only via one-off FOI copies; revisit on an open license at data.gov.il.
- Japan (JCAB / MLIT): per-record fee, bulk requests declinable, no copies; revisit on a per-tail open dataset or a statutory bulk channel.
- Mauritius (DCA): register is view-only, no bulk channel; no agency correspondence on record; revisit on a bulk channel or open license.
- Kenya (KCAA): fee-gated per-record extract; revisit on a bulk channel or open license.
- Romania (AACR): per-aircraft fee, CAPTCHA-walled; revisit if published on data.gov.ro under an open license.
- Rwanda (RCAA): register kept on premises; revisit on an open license or bulk channel.
- UK (CAA G-INFO): paid, single-PC, no-redistribute; revisit if terms change.

**Sanctions or conflict**

- Afghanistan, Belarus, Cuba, Iran, North Korea, Syria, Venezuela, Russia: OFAC/sanctions exposure; revisit if the sanctions framework changes.
- Iraq, Libya, Myanmar, Niger, Sudan, Yemen: conflict or sanctions posture; revisit when governance stabilizes.

**No register or no web presence**

- Andorra, Monaco, Liechtenstein (aircraft surface through FR/CH sources), Niue, Vatican: no own register.
- Micronesia, Nauru, Palau, Samoa, Tonga, Tuvalu: no separate public register found; PASO arrangement.
- Eritrea: no reachable web presence; revisit if restored.
- Timor-Leste: ANATL is air navigation only; no aircraft register authority.
- China (CAAC): register page is IE-only; revisit when that or the geopolitical exposure changes.
- Egypt (ECAA): statutory basis unverified; re-verify before any ingest.

Not on the avcodes list, same pattern, untracked: Bermuda, San Marino.

## 🔍 Deferred — contact path unresolved

| Country          | Agency        | Reason                                        | Recheck when                              |
| ---------------- | ------------- | --------------------------------------------- | ----------------------------------------- |
| Brunei           | DCA Brunei    | No published web presence                     | A web property or alternate contact shows |
| Kiribati         | MCIA Kiribati | No email on site                              | Site adds contact info                    |
| Mali             | ANAC Mali     | Contact page broken                           | Contact page populates                    |
| Marshall Islands | none found    | No separate civil aircraft register authority | RMI establishes an aircraft CAA           |
| Solomon Islands  | CAASI         | No email on site                              | Site adds email                           |
| Somalia          | SCAA          | Contact page empty                            | Contact page populates                    |

## Follow-up priorities

| Source       | Next action                                                |
| ------------ | ---------------------------------------------------------- |
| Saudi GACA   | Await register dataset publication request reply           |
| Oman CAA     | Await dataset publication or license-extension reply       |
| UAE GCAA     | Await reply; no register dataset on the open-data portal   |
| Ecuador DGAC | Check whether the register is a `datosabiertos.gob.ec` set |
| Bolivia DGAC | Classify the register terms                                |
