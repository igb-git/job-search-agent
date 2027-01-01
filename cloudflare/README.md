# Job Search Agent on Cloudflare

JavaScript version of the agent, for Cloudflare Workers. Once a day it searches every source,
scores new jobs with Claude Haiku and sends the best ones to Telegram. The Python version in
`../src` is separate and still works.

## How it runs

- **Schedule:** starts one hour before the alert time set in `config.js` and sends the message then.
- **`job-run`** starts one `job-source` workflow per source, then `job-score`, then sends.
- **`job-source`** searches one source and stores new jobs in D1 (table `jobs`).
- **`job-score`** downloads missing descriptions, applies the filters and scores with Haiku, in
  batches of 12. Titles matching `priorityTitles` in `config.js` go first, then the oldest jobs.

The free plan allows 50 outgoing requests per workflow and about 10 ms of CPU per step. That is
why work is split into small steps and workflows hand over to new ones.

## Setup

```bash
npm install
npx wrangler login
cp config.example.js config.js          # then edit: profile, keywords, sources
npx wrangler d1 create job-search-agent # put the ID in wrangler.jsonc
npx wrangler d1 execute job-search-agent --remote --file schema.sql
npx wrangler deploy
npx wrangler secret put ANTHROPIC_API_KEY   # also TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID;
                                            # ANTHROPIC_WORKSPACE_ID only if your key needs it
```

`config.js` is not committed, but it is uploaded to Cloudflare with the code. Run
`npx wrangler deploy` after every change to it.

To bring over the Python version's jobs (this replaces everything in D1):

```bash
node scripts/export-db.js ../data/jobs.db import.sql
npx wrangler d1 execute job-search-agent --remote --file import.sql
```

## Switches in `wrangler.jsonc`

- `SEND_ENABLED`: `"true"` sends Telegram messages. When off, matches stay stored and unsent.
- `triggers.crons`: `["0 7 * * *"]` turns on the daily run for an alert at 08:00 UTC, `[]` turns it
  off. In a time zone with summer time, list both possible UTC start hours.

## Useful commands

```bash
npm test                                    # checks against the Python version, see below
npx wrangler workflows trigger job-run      # full run now
npx wrangler workflows trigger job-run '{"sources":["Adobe"],"maxJobs":3}'
npx wrangler d1 execute job-search-agent --remote --command "SELECT * FROM runs ORDER BY started_at DESC LIMIT 5"
npm run logs                                # live log
```

## Adding a source

Add it to `sources` in `config.js`. A normal web page needs only an address and a link pattern.
A Workday company also needs one line in `src/adapters/extra.js`. Other JSON APIs need a module: `src/adapters/base.js` describes what it must contain.

## Tests

`npm test` runs self-contained checks, and compares each source with the Python version on
recorded pages. To record them (from the project root, about a minute):

```bash
PYTHONPATH=src .venv/bin/python cloudflare/test/make_fixtures.py
```
