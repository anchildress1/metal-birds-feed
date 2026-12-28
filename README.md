<div align="center">

# metal-birds-feed

[![CI](https://github.com/anchildress1/metal-birds-feed/actions/workflows/ci.yml/badge.svg)](https://github.com/anchildress1/metal-birds-feed/actions/workflows/ci.yml) [![License: Polyform Shield + Supplemental Terms](https://img.shields.io/badge/license-Polyform%20Shield%20%2B%20Supplemental%20Terms-blue)](LICENSE)

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=anchildress1_metal-birds-feed&metric=alert_status)](https://sonarcloud.io/project/overview?id=anchildress1_metal-birds-feed) [![Coverage](https://sonarcloud.io/api/project_badges/measure?project=anchildress1_metal-birds-feed&metric=coverage)](https://sonarcloud.io/project/overview?id=anchildress1_metal-birds-feed) <!-- prettier-ignore-start --><!--START_SECTION:rai-badge-->![AI attribution](https://img.shields.io/badge/AI%20attribution-73%25%20since%202026--05-C03070?style=flat)<!--END_SECTION:rai-badge--><!-- prettier-ignore-end -->

<img src="https://repository-images.githubusercontent.com/1226992141/b16e4cd0-4235-4d1f-b98d-ab54952e16f9" alt="Social banner image" />

</div>

**Give it an aircraft's tail number or ICAO hex code, and it tells you what that aircraft is:** make, model, type, and the owner or operator where the register publishes one.

- **The problem:** live flight tracking shows where a plane is, but little about what it is. That answer sits in national aircraft registers, and every country publishes its own as a different mix of CSVs, spreadsheets, PDFs, and web pages, in its own language.
- **What this does:** checks [those registers](#sources) on a daily schedule, converts them all to one format, and answers lookups through a small private API.
- **Who it's for:** it is the aircraft-details backend for Ashley's own copy of [metal-birds-watch](https://github.com/georgekobaidze/metal-birds-watch), a live flight tracker. You can fork the code and run your own; there is no public API to sign up for.

## What you're getting into

Before you copy it, three things decide whether you can:

- **You get the code, not the data.** Ashley's copy is private, and some registers gave permission to Ashley alone or for non-commercial use only. Before you pull a register into your own copy, check that its terms cover you. [DATA_LICENSES.md](DATA_LICENSES.md) records what each one allows.
- **It costs money.** Cloudflare R2 for the artifacts and Gemini for every PDF and non-English register; Cloud Run only if you serve the feed. See [What It Costs](docs/getting-started.md#what-it-costs-).
- **You are the operator.** Per-country data-use, storage, and privacy obligations land on whoever runs it. See [Legal Notice](#legal-notice).

## Setting it up

Two guides cover the whole path — accounts, credentials, first pull, local feed service — without assuming you read TypeScript:

- [docs/getting-started.md](docs/getting-started.md) — do it yourself, command by command
- [docs/getting-started-with-ai.md](docs/getting-started-with-ai.md) — have Claude Code or Codex drive it

`make help` lists every command.

## Working with AI agents

- [AGENTS.md](AGENTS.md) holds the rules every coding agent follows here: source posture, engine invariants, commit conventions. `CLAUDE.md` just points at it.
- [`.agents/skills/setup-metal-birds-feed/`](.agents/skills/setup-metal-birds-feed/SKILL.md) is the setup skill behind [docs/getting-started-with-ai.md](docs/getting-started-with-ai.md). Codex reads it from `.agents/`; `.claude/skills/` holds a symlink so Claude Code finds the same file.

## How it works

```mermaid
flowchart LR
  accTitle: metal-birds-feed data flow
  accDescr: A daily refresh reads each national register, maps its rows and translates non-English fields. The finished rows, translations included, are saved to Cloudflare R2 as aircraft data. Gemini's answers are also saved separately in R2 as caches, which only the refresh reads. Deploy builds the lookup database from the aircraft data and ships it to Cloud Run, which answers the app.

  REG([National registers])

  subgraph Refresh["1 · Daily refresh"]
    READ["Read the register<br/>(Gemini reads PDFs)"]
    MAP["Map to one format"]
    TR["Translate to English<br/>(Gemini, non-English only)"]
    READ --> MAP --> TR
  end

  subgraph R2["2 · Cloudflare R2, private"]
    DATA[("Aircraft data<br/>finished rows, translated")]
    CACHE[("Gemini caches<br/>PDF tables, translations")]
  end

  subgraph Serve["3 · Deploy and serve"]
    ASM["Build feed.sqlite"]
    RUN["Cloud Run lookup API"]
    ASM --> RUN
  end

  APP([Ashley's app])

  REG --> READ
  TR -->|finished rows| DATA
  READ <-.->|reuse past answers| CACHE
  TR <-.->|reuse past answers| CACHE
  DATA --> ASM
  RUN -->|aircraft details| APP
```

- **Aircraft data** is the only thing the feed is built from. Each source has its own files there, with translations already in the rows and the original wording kept beside them in the private copy.
- **Gemini caches** are separate files that only the refresh reads. They stop the same page or phrase from being paid for twice.
- GitHub Actions runs the refresh daily, one job per `sources/*.yaml`. Registers that block automated downloads are fetched by hand with `make ingest`.
- The feed service opens the assembled `feed.sqlite` read-only; nothing is fetched at request time. Mechanics live in [AGENTS.md](AGENTS.md), which is authoritative.
- Two endpoints, both bearer-gated, rate-limited, and batched to 500 keys:
  - **`POST /feed`** `{"hexes": ["a1b2c3"]}` → descriptive rows keyed by ICAO hex
  - **`POST /feed/registration`** `{"registrations": ["C-FABC"]}` → the same rows keyed by registration, plus `icao_hex`
- Registration is always present; a hex is not, hence both keys. Every row carries its upstream `attribution` string. Misses are omitted, not returned null.

## Deploying your own copy

- Secrets and variables the workflows read: [`.github/workflows/`](.github/workflows/) and [`.env.example`](.env.example).
- `FEED_TOKEN` is a Google Secret Manager binding on the Cloud Run service — never copied into GitHub or `.env`.
- Manual first deploy: [docs/getting-started.md](docs/getting-started.md#step-9-optional--put-it-on-the-internet).

## Adding a registry source

Source-use posture first, then every surface [AGENTS.md](AGENTS.md) lists. [docs/source-onboarding-checklist.md](docs/source-onboarding-checklist.md) tracks what is still in triage.

## Sources

Active sources, alphabetical by country; ID is the `sources/<id>.yaml` stem. Cleared-but-idle and in-triage sources live in [DATA_LICENSES.md](DATA_LICENSES.md) and [docs/source-onboarding-checklist.md](docs/source-onboarding-checklist.md).

<!-- prettier-ignore-start -->
| ID | Agency | Country | Status |
| --- | --- | --- | --- |
| `au-casa` | CASA | Australia | ✅ Live |
| `br-anac` | ANAC Brasil | Brazil | ✅ Live |
| `bg-caa` | CAA Bulgaria | Bulgaria | ✅ Live |
| `tc-ca` | Transport Canada | Canada | ✅ Live |
| `cl-dgac` | DGAC | Chile | ✅ Live |
| `hr-ccaa` | CCAA | Croatia | ✅ Live |
| `ee-tram` | Transpordiamet | Estonia | ✅ Live |
| `fj-caaf` | CAAF | Fiji | ✅ Live |
| `ge-gcaa` | GCAA | Georgia | ✅ Live |
| `hu-kh` | Közlekedési Hatóság | Hungary | ✅ Live |
| `jm-jcaa` | JCAA | Jamaica | ✅ Live |
| `lv-caa` | CAA Latvia | Latvia | ✅ Live |
| `lt-tka` | TKA | Lithuania | ⏸️ Paused — VPN-only upstream, manual refresh; last slice still served |
| `lu-dac` | DAC | Luxembourg | ✅ Live |
| `mv-caa` | CAA Maldives | Maldives | ✅ Live |
| `nl-ilt` | ILT | Netherlands | ✅ Live |
| `nz-caa` | CAA NZ | New Zealand | ✅ Live — manual browser drop (`make ingest`) |
| `no-caa` | Luftfartstilsynet | Norway | ✅ Live |
| `sg-caas` | CAAS | Singapore | ✅ Live |
| `es-aesa` | AESA | Spain | ✅ Live |
| `lk-caasl` | CAASL | Sri Lanka | ✅ Live |
| `ch-foca` | FOCA / BAZL | Switzerland | ✅ Live |
| `tw-caa` | CAA Taiwan | Taiwan | ✅ Live |
| `th-caat` | CAAT | Thailand | ✅ Live — manual browser drop (`make ingest`) |
| `faa` | FAA | United States | ✅ Live |
<!-- prettier-ignore-end -->

---

## Attribution

- The feed service returns each record with its authority's credit line; display it with the aircraft.
- Reading the R2 artifacts directly skips that: rows carry only a source ID, so attaching the credit is yours — strings in `src/service/attributions.ts`, conditions in [DATA_LICENSES.md](DATA_LICENSES.md).

---

## Security

- **Feed access:** bearer `FEED_TOKEN`, rate-limited, exact key lookups only. No list, filter, or bulk download.
- **Personal data:** private artifacts store whatever a register publishes, addresses and identifiers included. The feed serves only each party's name, kind, state, and country.
- **Gemini sees full pages:** PDF pages, owner names and addresses included, go to Google's paid Gemini API. [DATA_LICENSES.md](DATA_LICENSES.md) records that exposure per source.

---

## Legal Notice

- **Private output only.** The maintained deployment publishes no public API, dataset, or download.
- **You are the operator.** Per-country data-use, storage, caching, redistribution, and privacy obligations, and monitoring upstream term changes, are yours. The research in `DATA_LICENSES.md` is good-faith, not legal advice.
- **No liability.** Using, forking, or deploying this repository transfers none to the maintainer; see the `No Liability` section of the [LICENSE](LICENSE).

---

## License

[Polyform Shield 1.0.0 + Supplemental Terms](LICENSE)

- **You can** use, fork, and adapt it for your own work, inside your company, on client projects, or for teaching.
- **You can't** sell it, host it as a paid service, build a competing product on it, or otherwise make money from the project itself without written permission.
- **Public forks** keep the LICENSE file and credit: "Based on original work by Ashley Childress — see https://github.com/anchildress1/metal-birds-feed."
- **Upstream data terms** are yours to meet, register by register. The license covers the code, not the data.

---

## Author

**Ashley Childress**

[![dev.to](https://img.shields.io/badge/dev.to-0A0A0A?logo=devdotto&logoColor=fff&style=for-the-badge)](https://dev.to/anchildress1) [![LinkedIn](https://img.shields.io/badge/linkedin-%230077B5.svg?style=for-the-badge&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/anchildress1/) [![X](https://img.shields.io/badge/X-000000?style=for-the-badge&logo=x&logoColor=white)](https://x.com/anchildress1) [![BuyMeACoffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-ffdd00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black)](https://www.buymeacoffee.com/anchildress1)
