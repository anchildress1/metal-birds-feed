# Getting Started with an AI Assistant 🤖

For anyone who wants an AI coding assistant to drive the terminal. No TypeScript needed. Doing it by
hand instead? See [getting-started.md](getting-started.md); pick one path.

The repo ships a setup skill the assistant follows, so "set this up for me" becomes a checked, ordered process.

---

## Read This First ⚖️

The two rules in [getting-started.md](getting-started.md#read-this-first-) apply unchanged. The
assistant points you at [DATA_LICENSES.md](../DATA_LICENSES.md) and will not decide your license
question.

---

## What the Assistant Will and Won't Do

| It will                                                     | It will not                                        |
| ----------------------------------------------------------- | -------------------------------------------------- |
| Check what's installed and install what's missing           | Create your Cloudflare, Google, or GitHub accounts |
| Run every `make` command and read the output                | Type your password or click through a signup form  |
| Create your `.env` and tell you exactly which lines to fill | Invent, guess, or generate credentials             |
| Stop and wait when it needs something only you can do       | Spend your money without asking first              |

---

## Step 1 — Install an Assistant

Pick one; the skill works with either.

- Claude Code (Pro, Max, Team, Enterprise, or Console account): [code.claude.com/docs/en/setup](https://code.claude.com/docs/en/setup)
- Codex CLI (ChatGPT plan or OpenAI API key): [learn.chatgpt.com/docs/codex/cli](https://learn.chatgpt.com/docs/codex/cli)

---

## Step 2 — Get the Code

Do this yourself: the skill lives in the repo. Install Git as in
[getting-started.md](getting-started.md#step-1--install-the-tools), then:

```bash
git clone https://github.com/anchildress1/metal-birds-feed.git
cd metal-birds-feed
```

The assistant checks and installs everything else, including [mise](https://mise.run) and the
Node.js, pnpm and jq versions this project pins.

---

## Step 3 — Point Your Assistant at the Skill

Nothing to do. Start `claude` or `codex` from the cloned folder and say **"Set up this project
locally."** The skill lives once at `.agents/skills/setup-metal-birds-feed/SKILL.md`; Codex reads it
there and Claude Code follows the shipped `.claude/skills/` symlink.

> [!NOTE]
> **Windows without WSL:** git only recreates the shipped symlink if symlinks are enabled
> (`git config --global core.symlinks true`, plus Developer Mode or an elevated shell). Without
> that, `.claude/skills/setup-metal-birds-feed` clones as a text file containing a path, and Claude
> Code will not find the skill automatically. Tell Claude Code to read
> `.agents/skills/setup-metal-birds-feed/SKILL.md` directly, or work inside WSL where symlinks behave
> normally. Codex uses the real `.agents` copy and is unaffected.

---

## Step 4 — Configure MCP Servers (Optional but Useful)

Skippable: setup works without it, MCP only improves diagnosis. The assistant can run these for you.

- [Cloudflare MCP](https://github.com/cloudflare/mcp-server-cloudflare): inspect your R2 bucket. Uses your Cloudflare login; your R2 keys are never handed to it.
- [Cloudflare Docs MCP](https://docs.mcp.cloudflare.com/mcp): no login.
- [Context7](https://context7.com): current library docs; works without a key.
- Verify with `claude mcp list` or `codex mcp list`.

---

## Step 5 — Ask It to Set Things Up

The skill checks your machine, installs the pinned Node.js, pnpm and jq with mise, runs `make install` and
`make check`, then waits while you create your
R2 bucket and token. It writes `.env`, pulls one small registry, and stops for your decision before the full pull the local feed API needs.

Useful things to say along the way:

| Say this                                 | To get                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| "Just get to the point where tests pass" | Stop after `make check` — no accounts, no money                                 |
| "Set up MCP first"                       | MCP before anything else                                                        |
| "Use a different first source"           | It inspects that source's `format:` and `language:` and asks for any needed key |
| "I want to pull every configured source" | The full load — it will warn you about time and usage                           |
| "Explain what that command just did"     | A plain-language explanation, any time                                          |
| "Stop"                                   | It stops. Nothing is half-applied                                               |

---

## Safety Rails 🚧

The skill hard-codes these:

- Secrets go in `.env`, never the chat; "tell me when it's done" means it stopped and is waiting
- Never writes a credential it wasn't given, echoes `.env`, commits `.env`, or disables the secret scanner
- Confirms before the full pull (see [What It Costs](getting-started.md#what-it-costs-)) and before any Cloud Run deploy
- Never downloads a `manual: true` register; you save the file, it runs `make ingest`
- Sends licensing questions to `DATA_LICENSES.md`

If your assistant goes off-script, stop it and use [the manual guide](getting-started.md).

---

## When It Gets Stuck

Assistants stall. Usually it's one of these:

| Symptom                                        | What to try                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------ |
| It loops on a failing command                  | "Stop. Show me the exact error and don't fix it yet."                    |
| It never mentions the skill                    | "Read `.agents/skills/setup-metal-birds-feed/SKILL.md` and follow it."   |
| It asks for secrets in chat                    | Refuse. Put them in `.env` and say you did. That is the correct behavior |
| It claims something worked but nothing changed | "Run the verification step again and show me the actual output."         |
| MCP tools aren't available                     | `claude mcp list` / `codex mcp list`, then restart the assistant         |
