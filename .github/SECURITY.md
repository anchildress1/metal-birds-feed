# Security Policy 🛟

Found a hole? Tell me before you tell the internet, please—[report it privately](https://github.com/anchildress1/metal-birds-feed/security/advisories/new) and it stays between us while I fix it. No public issues or PRs for this one.

## What to send 🧭

- What you found, and where
- How to make it happen again
- What someone could do with it

A rough note is fine. I'd rather get a messy report today than a polished one never.

## What I care about most 🧲

- Getting into the feed without the bearer token, or around the rate limit
- Pulling more than exact key lookups—listing, filtering, or grabbing the whole database
- The feed serving owner or operator details beyond name, kind, state, and country
- Secrets leaking from the code, the workflows, or the image
- A file path escaping its sandbox

## Ground rules 🪧

- Only the latest release gets fixes
- Test against your own copy, not my deployment—[getting started](../docs/getting-started.md) shows you how to run one
- Don't keep or share anyone's personal data you stumble into
- Running a fork? That deployment is yours to secure
- Wrong aircraft data isn't a security bug, so a regular issue works great

This is a one-person project with no bug bounty—just my genuine thanks, and credit on the advisory if you want it.
