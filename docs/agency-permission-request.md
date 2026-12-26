# Aircraft Register Data — Permission Request Template

Variables: `{AGENCY_NAME}`, `{AGENCY_SHORT}` (acronym), `{AGENCY_EMAIL}`, `{COUNTRY}`, `{REGISTER_URL}`, `{SENDER_NAME}`, `{SENDER_EMAIL}`, `{REPO_URL}` (drop the line if the repo is not public).

## Email body

**To:** `{AGENCY_EMAIL}`
**Subject:** Permission to privately cache the {COUNTRY} Civil Aircraft Register with attribution

---

Dear {AGENCY_NAME},

I am writing on behalf of _metal-birds-feed_ ({REPO_URL}), a source-available, non-commercial data project I operate. The project normalizes publicly available national aircraft registers from various countries into a single common format. The normalized data is held in private operator storage; metal-birds-feed itself has no public API, public download, public query surface, or user-facing display. The data is intended only for non-commercial applications I operate.

I would like to include the {COUNTRY} civil aircraft register — which {AGENCY_SHORT} publishes at {REGISTER_URL} — as one of the project's data sources. The information I would normalize and store privately is identical in content to what is already publicly displayed on your register page, including the names, addresses and identifiers of owners, operators and other parties where the register publishes them. Those addresses and identifiers are never passed on to my applications. Where the register is a PDF, its pages are processed by Google's paid Gemini API.

If I proceed, I commit to the following:

1. Attribution to {AGENCY_SHORT}, with a link to {REGISTER_URL}, will be clearly cited inside the project itself — specifically in the repository README and a `DATA_LICENSES` document covering all sources. The project's data store remains private with no public read API, public download, public query surface, or user-facing display.
2. The data will be refreshed regularly from your published register so that corrections, additions, or removals are reflected over time.
3. I will honor any request from {AGENCY_SHORT} to remove or modify the project's use of the data, promptly and without dispute.

Before adding {COUNTRY} to the private pipeline, I respectfully request your guidance on three points:

1. Does {AGENCY_SHORT} permit private automated retrieval, storage, and non-commercial application use of the published register, with attribution?
2. If yes, is there a specific attribution text `{AGENCY_SHORT}` would like me to use? (For example: _"Source: `{AGENCY_NAME}` — `{REGISTER_URL}`"_.)
3. Are there any restrictions, conditions, or formal procedures I should follow?

If {AGENCY_SHORT} would prefer that the project not privately store or use the data, I will respect that decision and exclude {COUNTRY} from the project.

Thank you for your work maintaining the register, and for your time considering this request. I look forward to your reply.

Kind regards,

{SENDER_NAME}
Project lead, metal-birds-feed
{SENDER_EMAIL}
{REPO_URL}

---

## Notes for whoever is sending it

- Keep the tone formal and slightly deferential.
- Say "source-available, non-commercial", never "open source": the OSI definition allows commercial use, which this project does not.
- Do not commit to a refresh cadence in writing; "regularly" avoids pinning the project to a number.
- Send in English first; translate only replies that arrive in a local language.
