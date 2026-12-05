# Job Search Agent – Quick Reference

One-run CLI tool that scrapes tech career pages, scores postings with an LLM, and sends matches to Telegram.

---

> **IMPORTANT FOR FUTURE SESSIONS**: Before undertaking significant architectural work, read
> `docs/PROJECT_ANALYSIS.md` for deep-dive architecture details, implementation patterns,
> and constraints. When making architectural changes, update `docs/PROJECT_ANALYSIS.md`
> to keep it current.

## Commands

The project uses a plain virtual environment in `.venv/` (no Poetry). Run from the workspace root:

```bash
.venv/bin/python -m job_search_agent --check-config    # validate config.yaml and sources.txt (no network)
.venv/bin/python -m job_search_agent --check-sources   # first keyword per source: shows job links / API jobs found
.venv/bin/python -m job_search_agent --test-telegram   # send a test message
.venv/bin/python -m job_search_agent --dry-run         # FULL run, only Telegram sending is skipped (see warning)
.venv/bin/python -m job_search_agent                   # full run
.venv/bin/python -m job_search_agent -v ...            # debug logging
```

The installed console script is `job-search-agent` (same as `python -m job_search_agent`).

> **Warning – `--dry-run` is not a preview.** It downloads every source, scores jobs with
> the LLM, and stores them in `data/jobs.db`; it only prints matches instead of sending
> them. It takes minutes and uses LLM calls. To test a source cheaply use `--check-sources`,
> or call the adapter directly (see Debugging Tips).

## Architecture

```
sources.txt ──► cli.py ──► pipeline.py ──► adapters/ & pagetext.py ──► db.py & notify/
```

**Flow**: discover links (HTML search pages or adapters) → fetch job pages → filters → LLM score → Telegram notification

### Core Files

| File | Purpose |
|------|---------|
| `sources.txt` | Source registry (gitignored; template: `sources.example.txt`). Format below. |
| `config.yaml` | Keywords, profile, filters, LLM, limits, paths (gitignored; template: `config.example.yaml`). |
| `.env` | Secrets: Telegram token/chat ID, API keys (gitignored; template: `.env.example`). |
| `src/job_search_agent/cli.py` | CLI entrypoint; parses args, runs checks or `pipeline.run()`. |
| `src/job_search_agent/pipeline.py` | Orchestrates: discover → process → notify. |
| `src/job_search_agent/sources.py` | Parses `sources.txt`; validates `adapter:<key>` against `ADAPTERS`. |
| `src/job_search_agent/db.py` | SQLite store, table `jobs`. Each URL is downloaded, scored and sent once. |
| `src/job_search_agent/fetcher.py` | Polite HTTP client (per-host delay, retries, 5 MB limit, no JS, no robots.txt). |
| `src/job_search_agent/links.py` | Extracts job links from an HTML results page using the source's link pattern. |
| `src/job_search_agent/pagetext.py` | Converts HTML job pages to clean text for the LLM. |
| `src/job_search_agent/filters.py` | `JobFilter`: blocked countries and blocked keywords, applied before the LLM. |
| `src/job_search_agent/matcher.py` | Fills `prompts/score_job.txt`, calls the LLM, validates the JSON answer. |
| `src/job_search_agent/adapters/` | JSON API adapters for JavaScript-rendered career sites. |
| `src/job_search_agent/adapters/base.py` | `AdapterError`, `ApiJob`, `html_to_text()`, `job_text()`. |
| `src/job_search_agent/adapters/__init__.py` | Registry: `ADAPTERS` dict keyed by adapter name. |
| `src/job_search_agent/llm/` | LLM backends: Ollama (default), Claude, OpenAI. |
| `src/job_search_agent/notify/` | Telegram notifier with message formatting and error handling. |

### `sources.txt` format

```text
# HTML source: the search results page is a normal web page
name | search_url_with_{query} | link_pattern

# API source: jobs come from a JSON API through an adapter
name | adapter:<adapter_key> | posting_url_with_{id}
```

- `{query}` is replaced by each keyword from `config.yaml`.
- `link_pattern` is a regex that job posting URLs match. Without it the source is skipped.
- `<adapter_key>` must be a key of `ADAPTERS` (the display `name` can be anything).
- `{id}` is replaced by `ApiJob.id` to build the link sent to Telegram.
- Lines starting with `#` are ignored: park broken sources there.

## Adding a New Source

> **READ FIRST**: Before implementing a new adapter, consult `docs/ADAPTERS.md` for endpoint
> specifications, data mapping patterns, and the implementation checklist.

When creating, modifying, or debugging a job-source adapter:

1. Read `docs/ADAPTERS.md` to understand existing adapters and conventions.
2. **Verify the endpoint for real** (curl it, or ask the user to copy the request from the
   browser's developer tools → Network → Fetch/XHR). Never guess an endpoint from another
   company's pattern.
3. Follow the normalized `ApiJob` schema.
4. Add tests when a test suite exists (`tests/` is currently empty).
5. Update `docs/ADAPTERS.md` with the new source's implementation details.

### A. Check for a hosted job board (ATS) first

Many careers pages embed a third-party job board with a public JSON API. Search the page's
HTML for `greenhouse.io`, `lever.co`, `ashbyhq.com`, `myworkdayjobs.com`, `oraclecloud.com`,
`smartrecruiters`:

| ATS | How it shows up | Example adapter |
|-----|-----------------|-----------------|
| Greenhouse | `job-boards.greenhouse.io/<board>` | `greenhouse.py`: **no new module needed**, one registry line (see below) |
| Workday | `<host>.myworkdayjobs.com/<site>` | `workday.py`: **no new module needed**, one registry line (see below) |
| Oracle Recruiting Cloud | `.../sites/<site>/jobs`, API host `<id>.fa.<region>.oraclecloud.com` | `oracle_hcm.py`: **no new module needed**, one registry line |

### B. JSON API (Adapter Pattern)

1. Create `src/job_search_agent/adapters/<company>.py` with
   `search(fetcher, keyword) -> list[ApiJob]`. Use `adapters/amd.py` as the model.
2. Register it in `src/job_search_agent/adapters/__init__.py`:
   ```python
   from . import amd, greenhouse, ibm, mediatek, oracle_hcm, realtek, tencent, workday, <company>
   ADAPTERS: dict[str, Adapter] = {
       ...
       "<company>": <company>.search,  # ← add here
   }
   ```
   **Greenhouse company**: skip step 1 and register
   `"<key>": greenhouse.make_search("<board>")`, with the board name from
   the careers page HTML (`job-boards.greenhouse.io/<board>` or
   `embed/job_board/js?for=<board>`). Link template:
   `https://job-boards.greenhouse.io/<board>/jobs/{id}`.
   **Workday company**: register `"<key>": workday.make_search("<host>", "<tenant>", "<site>")`
   from the job search address `https://<host>/<site>`. Link template:
   `https://<host>/<site>/{id}`. See `docs/ADAPTERS.md` → Workday Sites.
3. Add to `sources.txt`:
   ```text
   <Company> | adapter:<company> | https://careers.<company>.com/jobs/{id}
   ```
4. Test it directly (see Debugging Tips), then with `--check-sources`.

Adapter rules:
- Put only the job description in `ApiJob.description`; the pipeline itself calls
  `job_text(job, company)` to add the Title/Company/Location header.
- If the search results have no description and each job needs its own request, set
  `ApiJob.fetch_description` instead (see `workday.py`): the pipeline calls it only for
  new jobs that pass the location filter. Never download details for every listed job.
- Return `None` from `_parse_job` for unusable entries; raise `AdapterError` only when the
  response as a whole has the wrong shape. The pipeline catches only `FetchError` and
  `AdapterError`; any other exception aborts the run.
- Deduplicate by ID and stop paginating on an empty page or a page with nothing new.

### C. HTML Page (No Adapter Needed)

1. Add a line to `sources.txt` with a search URL and a link pattern:
   ```text
   <Company> | https://jobs.<company>.com/search?q={query} | /job/\d+
   ```
2. Check it with `--check-sources`. `links.py` and `pagetext.py` handle the rest.

### D. JavaScript-Rendered Pages Without a Usable API

**Do not attempt** a simple HTTP-based adapter for JS-heavy pages: they return empty shells.

- **Workday-based**: supported by `workday.py` (Micron, Intel, NXP, Broadcom); not a parking reason any more.
- **Oracle HCM**: supported by `oracle_hcm.py` (TI); no session needed.
- **Company-specific search APIs** can still work: IBM's careers page uses ibm.com's site
  search (`ibm.py`). Look for the search request in the page's code or Network tab.

**Recommendation**: park these in `sources.txt` with a comment:
```text
# Ampere Computing | https://careers.amperecomputing.com/search/jobs?q={query} (Cloudflare-protected, JS-rendered)
```

## Important Defaults & Limits

- `MAX_BYTES` (fetcher): 5 MB per response
- `MAX_ATTEMPTS` (fetcher): 3 download attempts; `MAX_RETRY_WAIT_SECONDS`: 60
- `MAX_ATTEMPTS` (db): a job that fails to download or score is retried on up to 3 runs
- `DEFAULT_MAX_CHARS` (pagetext): 12,000 characters of job text sent to the LLM
- `MAX_DESCRIPTION_FETCHES_PER_SOURCE` (pipeline): 100 per-job detail requests per API source
  per run (Workday, Oracle HCM); new jobs over the limit wait for the next run
- `limits.delay_seconds` (config): pause between requests to the same host (default 3)
- Pagination: adapters cap at 10 pages × 20–100 jobs/page

## LLM & Scoring

- Prompt template: `src/job_search_agent/prompts/score_job.txt`, filled in by `matcher.py`.
- `job_text()` in `adapters/base.py` formats API jobs for the LLM (same shape as HTML output).
- Pre-LLM filters: `blocked_countries` and `blocked_keywords` in `config.yaml` → `JobFilter`
  in `filters.py`. A location with several places separated by `;` or `|` is blocked only
  if every place is blocked.
- Scoring settings: `limits.max_jobs_scored_per_run`, `limits.score_threshold`.

## Debugging Tips

```bash
# Validate config and sources without network access
.venv/bin/python -m job_search_agent --check-config

# Try one adapter directly (no database, no LLM)
PYTHONPATH=src .venv/bin/python -c "
from job_search_agent.fetcher import Fetcher
from job_search_agent.adapters import ADAPTERS
jobs = ADAPTERS['tenstorrent'](Fetcher(), 'UVM')
print(len(jobs)); [print(j.id, j.title, '|', j.location) for j in jobs[:5]]"

# Inspect stored jobs
sqlite3 data/jobs.db "SELECT source_name, status, count(*) FROM jobs GROUP BY 1, 2;"
sqlite3 data/jobs.db "SELECT title, score, reason FROM jobs WHERE score IS NOT NULL ORDER BY score DESC LIMIT 10;"
```

## Common Pitfalls

1. **JS-rendered pages**: the HTTP fetcher can't see the jobs. Look for an ATS or an
   internal JSON API (developer tools → Network → Fetch/XHR).
2. **Guessed endpoints**: an adapter written against an assumed URL fails with a DNS or
   HTTP error. Verify every endpoint with a real request before writing code.
3. **Wrong adapter key**: the `adapter:<key>` field in `sources.txt` must match a key in
   `ADAPTERS`; `--check-config` reports unknown keys.
4. **Non-JSON or reshaped API response**: the adapter raises `AdapterError`; the pipeline logs
   it and reports the source as failed.
5. **Duplicate processing**: each job URL is stored once in `data/jobs.db`; if results seem
   missing, check the `jobs` table (they may have been seen, scored or rejected earlier).
6. **Large one-shot APIs** (Greenhouse): `search()` runs once per keyword, so cache the
   download for the run instead of fetching it again for every keyword (`greenhouse.py`
   keeps one cache entry per board).

## Tests

No automated tests yet (`tests/` is empty; `pytest` is in the `dev` extra). Verify manually
with `--check-config`, `--check-sources`, direct adapter calls, and real runs.

## Repo Structure

```
.
├── pyproject.toml
├── README.md                  # user-facing setup and usage
├── AGENTS.md                  # ← this file
├── docs/
│   ├── ADAPTERS.md            # adapter reference and checklist
│   └── PROJECT_ANALYSIS.md    # architecture deep dive
├── config.example.yaml        # copy to config.yaml
├── sources.example.txt        # copy to sources.txt
├── .env.example               # copy to .env
├── tests/                     # empty for now
├── data/                      # created at runtime
│   └── jobs.db                # SQLite database
└── src/job_search_agent/
    ├── __main__.py
    ├── cli.py
    ├── pipeline.py
    ├── config.py
    ├── sources.py
    ├── db.py
    ├── fetcher.py
    ├── links.py
    ├── pagetext.py
    ├── filters.py
    ├── matcher.py
    ├── prompts/
    │   └── score_job.txt
    ├── adapters/
    │   ├── __init__.py
    │   ├── base.py
    │   ├── amd.py
    │   ├── mediatek.py
    │   ├── realtek.py
    │   ├── tencent.py
    │   ├── ibm.py
    │   ├── greenhouse.py      # any Greenhouse board: tenstorrent, asteralabs
    │   ├── workday.py         # any Workday site: micron, intel, nxp, broadcom
    │   └── oracle_hcm.py      # any Oracle Recruiting Cloud site: ti
    ├── llm/
    │   ├── __init__.py
    │   ├── base.py
    │   ├── ollama.py
    │   ├── claude.py
    │   └── openai.py
    └── notify/
        ├── __init__.py
        └── telegram.py
```
