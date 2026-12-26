# Getting Started (Do It Yourself) 🛠️

For anyone who wants to run their own copy and type the commands themselves. No TypeScript needed.
Prefer an AI assistant? Use [getting-started-with-ai.md](getting-started-with-ai.md) instead; pick one
path. Developers: see [README.md](../README.md) and [AGENTS.md](../AGENTS.md).

---

## Read This First ⚖️

Two rules are not optional:

- **Your copy is yours to self-host.** The code is source-available under
  [Polyform Shield](../LICENSE). The data output is private to the operator: no public download, no
  public API, no dataset you may republish.
- **You are responsible for your own license assessment.** Every registry in `sources/` was cleared
  for _Ashley's_ private use, some by name, and those clearances do not transfer to you. Before you
  pull any source, read its entry in [DATA_LICENSES.md](../DATA_LICENSES.md).

If the second rule is more than you signed up for, stop here.

---

## What It Costs 💸

| Service            | Required?                                              | Cost                                                                                                                                                   |
| ------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cloudflare R2      | Yes                                                    | The operator's first data load was an observed ~$6.50 USD in R2 charges, not a quote. R2 bills operations and stored bytes, not rows                   |
| Google AI (Gemini) | Yes, for a full pull: every PDF and non-English source | PDF reading: operator-estimated $0.50–$1.30 USD per 100 pages on first extraction, plus thinking tokens; later runs bill only changed five-page chunks |
| Google Cloud Run   | Only if you deploy                                     | Scale-to-zero; pennies unless you send it real traffic                                                                                                 |
| GitHub             | Only for automation                                    | Free                                                                                                                                                   |

- Rates: [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing). Check both before a full pull.
- A dry run never saves what Gemini reads, so it re-bills every PDF chunk not already stored.
- Translation sends only a few descriptive fields, for changed rows.

---

## Step 1 — Install the Tools

You need a terminal. On macOS that's **Terminal** or **iTerm**. On Windows, install
[WSL](https://learn.microsoft.com/windows/wsl/install) first and run everything inside it — the
build commands assume a Unix shell.

### Required

```bash
# mise — installs the Node.js, pnpm and jq versions this project pins
curl https://mise.run | sh
echo 'eval "$(~/.local/bin/mise activate zsh)"' >> ~/.zshrc    # bash: swap zsh for bash in both places

# Git — for downloading the code
#   macOS: installs with Xcode Command Line Tools
xcode-select --install
#   Ubuntu / Debian / WSL:
sudo apt-get update && sudo apt-get install -y git make python3 openssl
```

Close and reopen your terminal, then confirm:

```bash
mise --version
git --version
make --version
```

### Only if you plan to commit changes

Every commit runs a secret scanner. Without it, `git commit` fails.

```bash
# macOS
brew install gitleaks
# Ubuntu / Debian / WSL — see https://github.com/gitleaks/gitleaks#installing
```

### Only if you plan to deploy to Cloud Run

```bash
# https://cloud.google.com/sdk/docs/install
gcloud --version
```

---

## Step 2 — Get the Code

```bash
git clone https://github.com/anchildress1/metal-birds-feed.git
cd metal-birds-feed
```

Run every command from inside that folder ("no rule to make target" means you're not in it).

---

## Step 3 — Install the Project

```bash
mise trust && mise install    # Node.js, pnpm and jq, at the versions in .tool-versions
make install
```

Installs dependencies and git hooks. No accounts or keys needed.

---

## Step 4 — Prove It Works Before You Sign Up for Anything

```bash
make check
```

Runs formatter, linter, type checker, and tests, with no credentials and no network. End on every test file
passed; after that, every failure is configuration, not installation.

---

## Step 5 — Create a Cloudflare R2 Bucket

R2 is where your databases live. It is object storage — think "a folder in the cloud".

1. Sign up at [dash.cloudflare.com](https://dash.cloudflare.com/sign-up) (free).
2. In the left sidebar, click **R2**. Add a payment method when prompted — the free tier still
   applies, but R2 requires a card on file.
3. Click **Create bucket**. Name it anything (`metal-birds` works). Keep the default location.
4. Back on the R2 page, note the **Account ID** shown on the right. That's `MBF_R2_ACCOUNT_ID`.
5. Click **Manage R2 API Tokens** → **Create API token**.
   - Permission: **Object Read & Write**
   - Scope it to the one bucket you just made
6. Cloudflare shows you an **Access Key ID** and a **Secret Access Key**.
   **Copy both now** — the secret is shown exactly once.

---

## Step 6 — Create Your `.env` File

`.env` holds your keys and is gitignored.

```bash
cp .env.example .env
```

Open `.env` in any text editor and fill in the four values from Step 5:

```bash
MBF_R2_ACCOUNT_ID=your_account_id_here
MBF_R2_ACCESS_KEY_ID=your_access_key_here
MBF_R2_SECRET_ACCESS_KEY=your_secret_key_here
MBF_R2_BUCKET_NAME=metal-birds
```

> [!WARNING]
> Never paste these values into a chat, issue, screenshot, or commit. If one leaks, delete the token
> in the Cloudflare dashboard and make a new one.

### The Gemini key — for PDF registries and non-English registries

Gemini reads the table out of every `format: pdf` source (five pages per call, paced at
`GEMINI_REQUESTS_PER_MINUTE`, default 10) and renders descriptive fields in English for any source
whose `language:` is not `en`. Pages sent to Google include owner names and addresses where the
register prints them. The artifacts in your bucket store those addresses too, for every source that
publishes them. Check a source's YAML for `format:` and `language:`.

Skip this if you only pull English, non-PDF sources. Otherwise:

1. Get a free key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).
2. Fill in the existing `GEMINI_API_KEY=` line in `.env`. Never add a second one: the last
   assignment wins and a duplicate silently blanks yours. The same applies to every `.env` line in
   this guide.

```bash
GEMINI_API_KEY=your_key_here
```

A run that needs a missing key stops immediately and says so.

---

## Step 7 — Pull Your First Registry

Start with the Dutch register: small, English, no Gemini key, well under a minute. In `.env`, set
`REFRESH_SOURCE=nl-ilt`, then:

```bash
make refresh
tail -F logs/pipeline.log    # second terminal
```

Success is `event=pipeline_complete` in the log and `aircraft/nl-ilt.sqlite` in your R2 bucket.

### When you're ready for everything

Blank `REFRESH_SOURCE` in `.env` and run `make refresh` again.

- **Scope:** it pulls every config in `sources/`. Most run concurrently; Gemini sources queue one at
  a time. A cold first pull is dominated by the FAA register and the PDF queue; later runs skip
  sources that are current.
- **Licenses first:** a full pull downloads every config present, covered by your assessment or not.
  Re-read [DATA_LICENSES.md](../DATA_LICENSES.md), then delete what you are not covered for, before
  the pull:

  ```bash
  rm sources/<id>.yaml    # <id> is the filename stem, e.g. sources/es-aesa.yaml
  ```

- **Cost and keys:** check [What It Costs](#what-it-costs-). PDF and non-English sources stop the run
  without `GEMINI_API_KEY`.
- **Manual sources:** a few agencies put the file behind a browser check, and this project does not
  bypass one. Their configs say `manual: true`. Open the `url` from the YAML in your browser, save the
  register file the page links into a `drops/` folder, then:

  ```bash
  make ingest SOURCE=<id> FILE=drops/<file>
  ```

  - It validates mapping and record count before replacing the stored file; a rejected file leaves
    the previous one intact.
  - Later refreshes reuse the stored copy. Until you ingest once, `make refresh` reports that source
    failed; delete its YAML if you don't want it.

- **Dry run:** `DRY_RUN=true` in `.env` is a shape check only. It never translates, and PDF sources
  still call Gemini.

---

## Step 8 — Build and Run the Feed Locally

> [!IMPORTANT]
> This step needs every source still in `sources/`, not just Step 7's. `make assemble-feed` stops
> with `Missing feed rows for: … Run make refresh` rather than serve a feed with holes. To continue,
> blank `REFRESH_SOURCE` and run the full pull above. Stopping at Step 7 is legitimate.

Once every source has been pulled, merge them into one database:

```bash
make assemble-feed
```

Reads R2, writes `feed.sqlite`. A missing `MBF_R2_*` value or source slice stops it and is named.

Start the API and prove it answers for a key from your own database. Run this as one block: the
subshell keeps the token, server, and cleanup together.

```bash
(
  set -eu
  FEED_TOKEN=$(openssl rand -hex 16)          # a password for your own API; must be 16+ characters
  test "${#FEED_TOKEN}" -ge 16
  export FEED_TOKEN
  export MBF_FEED_DB_PATH=./feed.sqlite
  node src/service/server.ts &             # the command behind make serve
  SERVER_PID=$!                               # exact process to stop later
  trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT

  READY=false
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if curl -s -o /dev/null http://localhost:8080/feed; then READY=true; break; fi
    sleep 0.25
  done
  test "$READY" = true

  MARK=$(node -e 'const { DatabaseSync } = require("node:sqlite");
    console.log(new DatabaseSync("feed.sqlite", { readOnly: true })
      .prepare("SELECT registration_key FROM feed WHERE registration_key IS NOT NULL AND length(registration_key) BETWEEN 2 AND 10 LIMIT 1")
      .get().registration_key)')
  echo "Looking up: $MARK"
  RESPONSE=$(curl --fail-with-body -sS http://localhost:8080/feed/registration \
    -H "Authorization: Bearer $FEED_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"registrations\": [\"$MARK\"]}")
  RESPONSE="$RESPONSE" MARK="$MARK" node -e '
    const body = JSON.parse(process.env.RESPONSE ?? "");
    const mark = process.env.MARK ?? "";
    if (!Object.hasOwn(body, mark) || typeof body[mark] !== "object" || body[mark] === null)
      throw new Error(`lookup missed selected mark: ${mark}`);'
  kill "$SERVER_PID"
  trap - EXIT
)
```

The block exits cleanly only if the response contains the selected mark; `{}` is a failure. Both
endpoints (`/feed` by hex, `/feed/registration` by tail number) are in the
[README](../README.md#how-it-works).

---

## Step 9 (Optional) — Put It on the Internet

Only if the API must be reachable beyond your laptop. It costs money and puts your data on a server.
You need a billing-enabled Google Cloud project and an authenticated `gcloud` CLI.

In `.env`, set `GCP_PROJECT_ID=your-project-id`, then run the block below. It is safe to rerun after
an interruption: it creates only what is missing, and checks the secret has an enabled version
rather than trusting its metadata. A new deployment token is generated and stored in Secret Manager
only when none exists; the Step 8 token is not reused.

```bash
(
  set -eu
  export GCP_PROJECT_ID=your-project-id
  SERVICE_ACCOUNT="metal-birds-feed-run@${GCP_PROJECT_ID}.iam.gserviceaccount.com"
  gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
    artifactregistry.googleapis.com secretmanager.googleapis.com iam.googleapis.com \
    --project="$GCP_PROJECT_ID"
  PROJECT_NUMBER=$(gcloud projects describe "$GCP_PROJECT_ID" --format='value(projectNumber)')
  gcloud projects add-iam-policy-binding "$GCP_PROJECT_ID" \
    --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
    --role="roles/run.builder"
  if [ -z "$(gcloud iam service-accounts list --filter="email=$SERVICE_ACCOUNT" \
    --limit=1 --format='value(email)' --project="$GCP_PROJECT_ID")" ]; then
    gcloud iam service-accounts create metal-birds-feed-run \
      --display-name="metal-birds-feed runtime" --project="$GCP_PROJECT_ID"
  fi
  if [ -z "$(gcloud secrets list --filter='name=feed-token' \
    --limit=1 --format='value(name)' --project="$GCP_PROJECT_ID")" ]; then
    FEED_TOKEN=$(openssl rand -hex 16)
    test "${#FEED_TOKEN}" -ge 16
    printf '%s' "$FEED_TOKEN" | gcloud secrets create feed-token \
      --data-file=- --project="$GCP_PROJECT_ID"
  elif [ -z "$(gcloud secrets versions list feed-token --filter='state=ENABLED' \
    --limit=1 --format='value(name)' --project="$GCP_PROJECT_ID")" ]; then
    FEED_TOKEN=$(openssl rand -hex 16)
    test "${#FEED_TOKEN}" -ge 16
    printf '%s' "$FEED_TOKEN" | gcloud secrets versions add feed-token \
      --data-file=- --project="$GCP_PROJECT_ID"
  fi
  gcloud secrets add-iam-policy-binding feed-token \
    --member="serviceAccount:$SERVICE_ACCOUNT" \
    --role="roles/secretmanager.secretAccessor" --project="$GCP_PROJECT_ID"
  if ! gcloud artifacts repositories describe metal-birds-feed --location=us-east1 \
    --project="$GCP_PROJECT_ID" >/dev/null 2>&1; then
    gcloud artifacts repositories create metal-birds-feed --repository-format=docker \
      --location=us-east1 --project="$GCP_PROJECT_ID"
  fi
  printf '%s' '[{"name":"delete-old","action":{"type":"Delete"},"condition":{"tagState":"any"}},{"name":"keep-recent-3","action":{"type":"Keep"},"mostRecentVersions":{"keepCount":3}}]' > cleanup-policy.json
  gcloud artifacts repositories set-cleanup-policies metal-birds-feed \
    --project="$GCP_PROJECT_ID" --location=us-east1 --policy=cleanup-policy.json --no-dry-run
  rm cleanup-policy.json
  make deploy
)
```

- The `metal-birds-feed` repo holds only this service's images; the policy keeps the 3 newest. It is
  set here once so CI needs no admin rights, and `make deploy` never builds into the shared
  `cloud-run-source-deploy` repo.
- `make deploy` rebuilds `feed.sqlite` from R2 and ships it. It does not refresh: run `make refresh` first for fresh data.
- To use the deployed token in a later shell:

  ```bash
  export GCP_PROJECT_ID=your-project-id
  if FEED_TOKEN=$(gcloud secrets versions access latest \
    --secret=feed-token --project="$GCP_PROJECT_ID") && \
    test "${#FEED_TOKEN}" -ge 16; then
    export FEED_TOKEN
  else
    unset FEED_TOKEN
    printf '%s\n' 'Could not retrieve a valid feed token.' >&2
    false
  fi
  ```

- Daily automation: secrets and variables are listed under
  [Deploying your own copy](../README.md#deploying-your-own-copy).

---

## When Something Breaks 🔧

| What you see                                               | What it means                                           | Fix                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command not found: node` or `pnpm`                        | Terminal hasn't picked up the new install               | Reopen your terminal, then run `mise install` in the project folder                                                                                                                                                                                         |
| `command not found: make`                                  | Build tools missing                                     | macOS: `xcode-select --install` · Linux: `apt-get install make`                                                                                                                                                                                             |
| `Missing required environment variable: MBF_R2_ACCOUNT_ID` | `.env` is missing (Step 6) or that line is blank        | `cp .env.example .env` if it is missing, then fill in the key the message names                                                                                                                                                                             |
| `Missing required environment variable: GEMINI_API_KEY`    | A PDF source or a non-English source needs Gemini       | Add the key, or set `REFRESH_SOURCE` to an English, non-PDF source                                                                                                                                                                                          |
| `FEED_TOKEN must be set (at least 16 characters)`          | Token missing or too short                              | `export FEED_TOKEN=$(openssl rand -hex 16)`                                                                                                                                                                                                                 |
| `gitleaks not found` when committing                       | Secret scanner isn't installed                          | `brew install gitleaks` — do not skip the hook                                                                                                                                                                                                              |
| Refresh looks stuck                                        | You're pulling every configured registry at once        | Tail `logs/pipeline.log` — each source logs `elapsed_ms` as it finishes, and `feed_published` marks the end. A cold first pull reads every PDF register through Gemini one at a time, paced at `GEMINI_REQUESTS_PER_MINUTE`, so it can run for many minutes |
| An R2 `403` or `AccessDenied`                              | Token lacks write access or is scoped to another bucket | Recreate it with **Object Read & Write** on the right bucket                                                                                                                                                                                                |
