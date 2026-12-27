# metal-birds-feed — Product Spec

**Status:** v1–v3 shipped; v4 (Georgia) not started
**Owner:** Ashley (anchildress1)
**Last updated:** 2026-12-06
**Consumes by:** Personal forked deployment of [metal-birds-watch](https://github.com/georgekobaidze/metal-birds-watch)

---

## Problem Statement

`metal-birds-watch` displays live ADS-B traffic but has no way to enrich a tail number or ICAO hex code with anything beyond what the ADS-B feed alone provides. Existing enrichment APIs (Aviation Edge, OpenSky's commercial tier, etc.) are paid, rate-limited, or both. National aviation registries publish data of varying quality, accessibility, and licensing — some clean bulk CSVs under open licenses, some web search interfaces, some PDF dumps, some paid Excel under restrictive single-PC licenses. Painful to consume directly.

`metal-birds-feed` maps each national registry into a normalized SQLite artifact in a private Cloudflare R2 bucket (free tier) and serves exact lookups by registration ID and ICAO hex to Ashley-operated applications through a private feed service (CC.4). One mapping engine, many config-driven source mappings.

---

## Goals

1. **FAA registry, fully mapped.** Shipped (v1).
2. **Transport Canada, same shape, config only.** Shipped (v2); proved the engine generalizes.
3. **Netherlands ILT and CAA NZ.** Shipped (v3); exercised two schema dialects, two file formats, and the CC.2 protocol.
4. **Georgia (GCAA), 4L prefix, small fleet.** Planned (v4). Sentimental priority — the operator's site lives there. Possibly the first source without a clean bulk download.

Shipped sources and their specifics live in `sources/*.yaml`, `DATA_LICENSES.md`, and the README sources table; this spec does not enumerate them.

UK CAA is excluded (see Blocked). Ireland (IAA) and other EU member-state registries are post-v4, each gated on CC.1 and CC.2. EASA keeps no aircraft registry, so there is no single "EU" source.

The mapping engine stays generic: a new country is a config file (plus a parser path when the format needs one), never a change to the engine's row-mapping logic.

---

## Non-Goals

1. **Aircraft photos.** No registry provides them, and scraping the sites that do violates their terms.
2. **Live flight data.** `metal-birds-watch` stays the source of live position; this only answers "what is N12345 / hex A1B2C3?"
3. **Real-time refresh.** The pipeline syncs at each registry's cadence.
4. **Ownership tracing across LLC shells.** This is a registry mirror, not an investigative tool.
5. **Any public, commercial, or query-surface access, and serving party data beyond name/kind/state/country.** See CC.3, CC.4, CC.6, and `AGENTS.md`.

---

## User Stories

- As the metal-birds-watch backend, I want to look up an aircraft by ICAO hex so that I can enrich a live ADS-B blip with manufacturer, model, owner, and airframe type.
- As the metal-birds-watch backend, I want to look up an aircraft by registration so that I can resolve user-entered tail numbers without knowing the hex.
- As the metal-birds-watch backend, I want one stable JSON shape across all source countries so that I do not branch enrichment logic per registry.
- As a forker, I want to point the engine at my own R2 bucket and run my own pipeline so that the feed is reusable under my own per-source source-use assessment.

---

## Requirements

### Cross-Cutting (CC) — applies to every source

**CC.1 Source-use classification.** Each source's use posture is recorded in `DATA_LICENSES.md` under one of:

- **Open** — public domain, OGL, CC BY (no NC), CC0, or equivalent. No usage restriction beyond attribution.
- **Private-use** — public, fetchable, and parseable source where private non-commercial caching/application use is allowed or not prohibited, but public redistribution is not proven.
- **Restrictive** — paid single-PC, no-copy, no-storage, no-scraping, view-only, no-redistribute with storage implications, or active denial. **Excluded from the project entirely.**
- **Unknown** — pending source-use research and/or permission-email reply. Source is not slotted until private caching/storage posture resolves.

**CC.2 Permission protocol.** For Private-use and Unknown sources, exhaust public research first: registry page, download page, robots/terms, open-data portal, and any visible source-use/license declaration. Send the agency permission email (template at `docs/agency-permission-request.md`) only when private caching/storage remains unclear. The agency's email thread is the verbatim reply record; `DATA_LICENSES.md` captures only status, source-use posture, and any attribution/use terms quoted exactly. If no reply within 30 calendar days from the send date and no terms prohibit private caching, the source may proceed for private operator use on the public-record argument: the data is already publicly available, the output remains private to Ashley's applications, attribution is preserved, and any later removal request is honored promptly.

**CC.3 Non-commercial operator deployment.** The operator deployment of `metal-birds-feed` (read by Ashley-operated applications such as `metal-birds-watch`) must remain non-commercial for the lifetime of any Private-use source it ingests. Ads, sponsorship, monetization, or sale on the consumer site invalidates CC BY-NC and "personal-use" source terms, requiring those sources to be removed before any commercial change.

**CC.4 Private output only.** The maintained deployment writes normalized artifacts only to Ashley's private R2 bucket. R2 is a build and intermediate store: only the operator's own pipeline credentials read it, and no application or third party does. Ashley-operated applications are served through the feed service below. There is no hosted **public** read endpoint, public download, public query surface, or public dataset publication. A **private, authenticated** endpoint is not a public read API and remains permitted under this rule: the feed service (Cloud Run, serving one consolidated `feed.sqlite`) serves a descriptive point-lookup slice to a single authorized consumer application over a UUID bearer secret, rate-limited, server-side — no unauthenticated access, no bulk/enumeration/query surface, no full-artifact access. Two keys are exposed, `icao_hex` and a normalized registration, because a register does not have to publish a Mode S address; both are batched exact lookups on a unique key, which is what keeps this inside the rule. Adding an attribute query, filter, or list surface would not be. The prohibition is on _public_ (unauthenticated) surfaces; an authenticated private API for a named consumer is not one. Source-available code (Polyform Shield) lets third parties fork and self-host against their own R2 buckets and their own per-source source-use assessments.

**CC.5 Storage/caching gate.** The decisive blocker for non-open sources is private storage. If a source's terms prohibit copying, caching, automated extraction, database storage, or use beyond on-site viewing, exclude it unless written permission exists. If terms are silent and the source is publicly fetchable and parseable, it may proceed as Private-use after CC.2 research.

**CC.6 Published personal data.** Whatever a register publishes about a party (postal address, identifiers, co-parties, trade and care-of names) is stored in the private per-source artifact. The served feed slice carries only the party's name, kind, state, and country.

### Core platform (shipped)

**R0.1 Canonical schema.** Single source of truth in `src/schema.ts`, shared by engine and consumers.

**R0.5 Artifact model.** One SQLite artifact per source plus a state object. A hex or registration can match several historical rows; consumers filter `status IN ('valid', 'unknown')` for current — `unknown` marks a register that publishes no status, so its listed rows are current without being stated valid.

**R0.6 Refresh.** A daily GitHub Actions cron; each source's `cadence_days` gates whether it does work on a given run. A failed run leaves the previous R2 state untouched. GHA disables scheduled workflows after 60 days of repo inactivity; the weekly grouped Dependabot updates (`.github/dependabot.yml`), once merged, are the commits that keep the repo active, and the operator re-enables the cron manually if it ever lapses.

### Planned — Georgia (GCAA), v4

**R3 Data source research (blocks any `sources/ge-gcaa.yaml`).** Establish how gcaa.ge publishes its aircraft register and whether its terms or robots prohibit automated extraction (CC.5); an HTML register page is acceptable if they do not. Checked: robots.txt allows the register page, the site states no terms of use or reuse conditions, and the register is plain server-rendered HTML tables with no challenge. An English email went to the agency on 2026-05-07 and only an auto-reply came back, so the CC.2 30-day fallback has elapsed (2026-06-06). Non-Latin owner names must round-trip end to end.

**Acceptance:** a consumer point-querying the feed for a Georgian registration or hex gets a valid record, and Georgian-script owner names come through without mojibake.

### Future Considerations

- **Ireland (IAA).** EI-prefix, XLSX; classification and any CC.2 email still pending.
- **EU member-state registries.** One config per country; prioritize license clarity over fleet size, Open sources first.
- **Photo-URL hook.** A nullable `photo_url` populated from a legally clean source (Wikimedia Commons at minimum). Defaults to null.
- **Sibling project: NTSB accident-history feed.** Same engine pattern; out of scope here.

#### Blocked

**UK CAA.** G-INFO is a paid product under a single-PC license that forbids copying and distribution without written CAA consent, incompatible with private R2 storage. Excluded under CC.1 (Restrictive). Revisit only if the licensing changes.

**Public read API (revival).** Not planned. It would need a separate product decision plus every exposed source being Open under CC.1. Until then, CC.4 stands.

---

## Success Metrics

- **R2 free tier:** the whole project fits in it. Passing 10 GB means something is wrong with the implementation.
- **Reuse:** at least one fork outside `metal-birds-watch` self-hosts the engine against its own R2 bucket. Loose target; proves the engine is reusable, not just a private subroutine.

---

## Timeline

No external deadlines; this is a personal project. v4 Georgia: not started, gated on R3. Future registries are added when motivated, each beginning with CC.1 and CC.2. The live roster is the [README sources table](README.md#sources).

---

## Appendix: Out of scope

- Operator / airline data, flight schedules, historical positions, and market data: not registry data.
- Maintenance / accident history: NTSB maintains it; a possible sibling project.
