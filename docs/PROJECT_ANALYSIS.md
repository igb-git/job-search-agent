# Job Search Agent - Project Analysis

## Purpose

This document provides a deep-dive analysis of the job-search-agent project for developers undertaking significant architectural work. It complements the quick-reference `AGENTS.md` with technical details, implementation notes, and architectural decisions.

> **Note for AI Agents**: Before undertaking significant work on this project, read this document to understand the architecture, constraints, and patterns. Keep this document updated when making architectural changes.

## High-Level Architecture

```
┌─────────────┐     ┌──────────┐     ┌─────────────┐     ┌──────────────┐
│ sources.txt │ ──► │ cli.py   │ ──► │ pipeline.py │ ──► │ adapters/    │
└─────────────┘     └──────────┘     └─────────────┘     │ pagetext.py  │
                                                       └──────────────┘
                                                                │
                                                                ▼
                                                        ┌─────────────┐
                                                        │  db.py      │
                                                        │  LLM client │
                                                        │  filters    │
                                                        └─────────────┘
                                                                │
                                                                ▼
                                                       ┌──────────────┐
                                                       │ notify/      │
                                                       │ Telegram    │
                                                       └──────────────┘
```

### Data Flow

1. **Discovery**: Parse `sources.txt` to identify URLs to fetch
2. **Fetching**: Use `fetcher.py` to download job pages (HTML or JSON)
3. **Extraction**: 
   - HTML pages → `pagetext.py` converts to clean text
   - JSON APIs → adapters → `ApiJob` objects → `job_text()` helper. Adapters whose
     search results have no description (Workday) attach `ApiJob.fetch_description`;
     `_discover_api` calls it only for new, location-passing jobs (see Adapter Architecture)
4. **Processing**: LLM scores jobs against the `profile` in `config.yaml`
5. **Notification**: Telegram sends matches via `notify/telegram.py`
6. **Persistence**: SQLite table `jobs` in `data/jobs.db`; each job URL is stored once

## Key Constraints & Defaults

### Fetcher (`fetcher.py`)

| Setting | Value | Purpose |
|---------|-------|---------|
| `MAX_BYTES` | 5 MB | Maximum response size to prevent DoS |
| `MAX_ATTEMPTS` | 3 | Retry count for transient failures; if the site never answers, `FetchError.unreachable` makes the pipeline skip the source's other keywords |
| `MAX_RETRY_WAIT_SECONDS` | 60 | Backoff between retries |
| JavaScript Support | ❌ None | HTTP client only; no JS execution |

**Implication**: JavaScript-rendered pages (such as Workday) return empty shells. These require either:
- Reverse-engineered internal API endpoints
- JS execution (Playwright/Selenium)
- Skipping entirely

### Text Extraction (`pagetext.py`)

| Setting | Value | Purpose |
|---------|-------|---------|
| `DEFAULT_MAX_CHARS` | 12,000 | Trim oversized content for LLM context |

**Rationale**: about 3,000 tokens, comfortable for a 14B local model

### Pagination (Adapters)

Typical pattern: **at most 10 pages × 20–100 jobs/page per keyword**.

### Description Downloads (`pipeline.py`)

| Setting | Value | Purpose |
|---------|-------|---------|
| `MAX_DESCRIPTION_FETCHES_PER_SOURCE` | 100 | Most per-job detail requests per API source per run |

New jobs beyond the limit are not stored, so the next run picks them up. Only the first
runs of a large Workday company hit the limit.

## JavaScript-Rendered Backend Patterns

### Workday – implemented: `adapters/workday.py`

**Characteristics** (verified 2026-12-05):
- Site: `https://<host>/<site>`, e.g. `adobe.wd5.myworkdayjobs.com/external_experienced`. The host
  varies (`wd1`, `wd5`, or none); a wrong host answers HTTP 422.
- Search: `POST https://<host>/wday/cxs/<tenant>/<site>/jobs` with
  `{"appliedFacets": {}, "limit": 20, "offset": n, "searchText": kw}`. No session, cookies
  or authentication.
- `total` is only correct on the first page (later pages say 0).
- Search results have no description. Details: `GET .../wday/cxs/<tenant>/<site>/<externalPath>`
  → `jobPostingInfo` (`jobDescription` HTML, `location`, `additionalLocations`, `country`).
- Public link: `https://<host>/<site>/<externalPath>`; the ID therefore contains `/`.

### Recommendation

**Do not attempt** to scrap JS-rendered pages directly via HTTP. Instead:
1. Check if internal APIs are accessible (inspect browser dev tools)
2. Document backend technology in `sources.txt` with parked comments
3. Consider JS runners if API access is blocked

## Adapter Architecture

### Base Interface (`adapters/base.py`)

```python
@dataclass(frozen=True)
class ApiJob:
    id: str                    # company's job ID, substituted into the source's {id} link template
    title: str
    location: str | None       # several places may be separated by ';' or '|'
    description: str | None    # plain text, job description only
    fetch_description: Callable[[Fetcher], str | None] | None = None  # lazy details (Workday)
```

**Helper Function**: `job_text(job: ApiJob, company: str) -> str`, called by the pipeline (not
by adapters). Adds the Title/Company/Location header so API jobs look like HTML pages to the LLM.

### Lazy Descriptions (`pipeline._discover_api`)

For each job an adapter returns:

1. Build the URL: `job_url.replace("{id}", quote(job.id, safe="/"))`. `/` is kept because
   Workday IDs are paths.
2. Apply the location filter.
3. If the job has `fetch_description`, passes the filter and `db.has_job(url)` is false, call
   it (at most `MAX_DESCRIPTION_FETCHES_PER_SOURCE` times per source per run). On
   `FetchError`/`AdapterError`, or over the limit, the job is skipped **without being stored**,
   so the next run tries again.
4. `db.add_job(...)` with `job_text(job, source.name)` as the description.

Known jobs therefore cost no detail request. The processing step never downloads an API
job's URL unless its description is empty, which for Workday would fail (JavaScript page).

### Registry Pattern (`adapters/__init__.py`)

```python
from . import workday
from .extra import EXTRA_ADAPTERS

ADAPTERS: dict[str, Adapter] = {
    # Workday sites
    "adobe": workday.make_search("adobe.wd5.myworkdayjobs.com", "adobe", "external_experienced"),
    **EXTRA_ADAPTERS,
}
```

`extra.py` (Python) and `extra.js` (Cloudflare) hold the user's own adapters. They are empty in the
project, so a fork can fill them in and still merge updates without conflicts.

Platform modules (`workday.py`) provide `make_search(...)`, which returns a
`search(fetcher, keyword)` bound to one company. Company-specific APIs have their own module.

**Adding a New Adapter**:
1. Platform already supported? Add one `make_search(...)` line. Otherwise create
   `<company>.py` with `search(fetcher, keyword) -> list[ApiJob]`
2. Register in `EXTRA_ADAPTERS` (`adapters/extra.py`)
3. Add `<Company> | adapter:<key> | <link with {id}>` to `sources.txt`
4. Document in `docs/ADAPTERS.md`

## State Management

### SQLite Database (`data/jobs.db`)

**Table**: `jobs`
- Stores unique job URLs
- Prevents duplicate processing across runs
- Ensures idempotency: same job processed only once

**Debugging**: 
```bash
sqlite3 data/jobs.db "SELECT * FROM jobs LIMIT 10;"
```

## LLM Integration

### Client (`llm/base.py`)

- Default: Ollama (local LLM)
- Configurable via `config.yaml`

### Prompt Template (`matcher.py`)

- Job description + criteria → relevance score (0–10)
- Includes location, role, level filters from `config.yaml`

### Filters (`config.yaml` → `filters.py`)

```yaml
job_filter:
  locations: []           # Empty = all locations
  roles: []               # e.g., ["sales", "finance"]
  levels: []              # e.g., ["junior", "mid", "senior", "lead"]
```

**Matching Logic**: 
- `OR` logic for roles/levels: match any in list
- `OR` logic for locations: match any in list
- If list empty: no filtering applied

## Cloudflare Version (`cloudflare/`)

A JavaScript port for Cloudflare Workers, separate from the Python code. Setup and commands are in
`cloudflare/README.md`. Differences from the Python version:

- Workflows replace the single process: `job-run` → `job-source` (one per source) → `job-score`
  (batches of 12). A workflow hands over to a new one before the free plan's limit of 50 requests.
- Storage is D1 with the same `jobs` table, plus `api_id` and a `runs` log. `canonicalUrl()` must
  keep giving the same result as `db.canonical_url()`, or imported jobs would be scored again.
- Descriptions that need their own request are downloaded just before scoring, not at discovery.
- An adapter with `allKeywords` lists every job in one request; keywords are checked before scoring,
  and jobs that mention none are stored as rejected.
- Only Claude is supported for scoring.

When changing a filter, adapter or the prompt, change both versions and run the parity tests
(`cloudflare/README.md` → Tests).

## Testing Strategy

**Current State**: No automated tests

**Verification Method**: 
```bash
poetry run job-search --dry-run
```

**What It Shows**:
- Which sources will be processed
- URLs to be fetched
- No actual job processing

## Common Pitfalls

### 1. JavaScript-Rendered Pages

**Symptom**: Empty job listings returned

**Cause**: HTTP fetcher cannot execute JavaScript; sites such as Workday return shells

**Solution**: 
- Park source with `#` in `sources.txt`
- Research internal APIs via browser dev tools
- Consider JS runners (Playwright/Selenium) if needed

### 2. Wrong Adapter Key

**Symptom**: `AdapterNotFoundError` or source ignored

**Cause**: Name in `sources.txt` doesn't match key in `ADAPTERS` dict

**Solution**: Verify spelling and case sensitivity

### 3. Non-JSON API Response

**Symptom**: `AdapterError` raised

**Cause**: API returns unexpected format or authentication failure

**Solution**: Check adapter code, inspect API documentation, verify endpoints

### 4. Duplicate Processing

**Symptom**: Same jobs appear in multiple runs

**Cause**: Database not persisting between runs (missing `data/jobs.db`)

**Solution**: Ensure `data/jobs.db` exists and is not deleted between runs

## Development Workflow

1. **Understand Target**: Identify URL type (HTML, JSON API, JS-rendered)
2. **Research**: Check browser dev tools for internal APIs (if JS-rendered)
3. **Implement**:
   - HTML: No changes needed; add to `sources.txt`
   - JSON API: Create adapter, register, add to `sources.txt`
   - JS: Park in `sources.txt` with comments
4. **Test**: Run `--dry-run` to verify source discovery
5. **Validate**: Run actual search, check logs for errors
6. **Document**: Update this analysis and `AGENTS.md` if architectural changes made

## Debugging Commands

```bash
# See sources being processed
poetry run job-search --dry-run

# Check processed jobs
sqlite3 data/jobs.db "SELECT * FROM jobs WHERE url LIKE '%adobe%' LIMIT 5;"

# Enable verbose logging
export PYTHONPATH=src && poetry run python -m job_search_agent.pipeline --verbose

# Inspect specific adapter
poetry run python -c "from src.job_search_agent.adapters import workday; print(workday.search.__doc__)"
```

## Future Improvements

1. **Automated Testing**: Add pytest suite for adapters and fetcher
2. **JS Support**: Integrate Playwright for JS-rendered pages
3. **Incremental Updates**: Track job status (new, updated, closed)
4. **Rate Limiting**: Per-source throttling to be polite
5. **Configurable Outputs**: CSV/JSON export in addition to Telegram

## Maintenance Notes

- **Update Frequency**: Run weekly to catch new postings
- **Source Health**: Monitor adapter errors; park broken sources
- **API Changes**: Job boards change endpoints; watch for `AdapterError` spikes
- **Token Limits**: Adjust `DEFAULT_MAX_CHARS` if LLM context issues arise

---

**Last Updated**: 2027-01-01
**Author**: Job Search Agent Team
