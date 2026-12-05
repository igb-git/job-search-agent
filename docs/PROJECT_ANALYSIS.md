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
| `MAX_ATTEMPTS` | 3 | Retry count for transient failures |
| `MAX_RETRY_WAIT_SECONDS` | 60 | Backoff between retries |
| JavaScript Support | ❌ None | HTTP client only; no JS execution |

**Implication**: JavaScript-rendered pages (Workday, Oracle HCM) return empty shells. These require either:
- Reverse-engineered internal API endpoints
- JS execution (Playwright/Selenium)
- Skipping entirely

### Text Extraction (`pagetext.py`)

| Setting | Value | Purpose |
|---------|-------|---------|
| `DEFAULT_MAX_CHARS` | 12,000 | Trim oversized content for LLM context |

**Rationale**: about 3,000 tokens, comfortable for a 14B local model

### Pagination (Adapters)

Typical pattern: **at most 10 pages × 20–100 jobs/page per keyword**. Greenhouse and Realtek
return everything in one request.

### Description Downloads (`pipeline.py`)

| Setting | Value | Purpose |
|---------|-------|---------|
| `MAX_DESCRIPTION_FETCHES_PER_SOURCE` | 100 | Most per-job detail requests per API source per run |

New jobs beyond the limit are not stored, so the next run picks them up. Only the first
runs of a large Workday company hit the limit.

## JavaScript-Rendered Backend Patterns

### Workday (Micron, Intel, NXP, Broadcom) – implemented: `adapters/workday.py`

**Characteristics** (verified 2026-12-05):
- Site: `https://<host>/<site>`, e.g. `intel.wd1.myworkdayjobs.com/External`. The host
  varies (`wd1`, `wd5`, or none as for NXP); a wrong host answers HTTP 422.
- Search: `POST https://<host>/wday/cxs/<tenant>/<site>/jobs` with
  `{"appliedFacets": {}, "limit": 20, "offset": n, "searchText": kw}`. No session, cookies
  or authentication.
- `total` is only correct on the first page (later pages say 0).
- Search results have no description. Details: `GET .../wday/cxs/<tenant>/<site>/<externalPath>`
  → `jobPostingInfo` (`jobDescription` HTML, `location`, `additionalLocations`, `country`).
- Public link: `https://<host>/<site>/<externalPath>`; the ID therefore contains `/`.

### Oracle HCM Fusion Cloud (TI) – implemented: `adapters/oracle_hcm.py`

**Characteristics** (verified 2026-12-05 for TI):
- Careers page `https://careers.ti.com/en/sites/CX/jobs`; the API host is in the page HTML
  (`edbz.fa.us2.oraclecloud.com`).
- Search: `GET https://<host>/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList&finder=findReqs;siteNumber=CX,keyword=<kw>,limit=25,offset=0`
  No session or token needed.
- The list's short description is empty for TI. Details:
  `recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=ById;Id="<id>",siteNumber=CX`
  → `ExternalDescriptionStr`, `ExternalQualificationsStr`.
- Public link: `https://careers.ti.com/en/sites/CX/job/<id>`.
- Uses the same `fetch_description` mechanism as Workday.

### Company Site Search (IBM) – implemented: `adapters/ibm.py`

- The careers page is JavaScript-rendered; its search box calls ibm.com's general site search,
  `POST https://www-api.ibm.com/search/api/v2` with `appId: careers`, `scopes: [careers2]`
  (values set in the page HTML). Hits include the full job text, so no detail requests.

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
from . import amd, greenhouse, ibm, mediatek, oracle_hcm, realtek, tencent, workday

ADAPTERS: dict[str, Adapter] = {
    "amd": amd.search,
    "mediatek": mediatek.search,
    "realtek": realtek.search,
    "tencent": tencent.search,
    "ibm": ibm.search,
    # Oracle Recruiting Cloud sites
    "ti": oracle_hcm.make_search("edbz.fa.us2.oraclecloud.com", "CX"),
    # Workday sites
    "micron": workday.make_search("micron.wd1.myworkdayjobs.com", "micron", "External"),
    "intel": workday.make_search("intel.wd1.myworkdayjobs.com", "intel", "External"),
    "nxp": workday.make_search("nxp.myworkdayjobs.com", "nxp", "careers"),
    "broadcom": workday.make_search("broadcom.wd1.myworkdayjobs.com", "broadcom", "External_Career"),
    # Greenhouse boards
    "tenstorrent": greenhouse.make_search("tenstorrent"),
    "asteralabs": greenhouse.make_search("asteralabs"),
}
```

Platform modules (`greenhouse.py`, `workday.py`, `oracle_hcm.py`) provide `make_search(...)`, which returns a
`search(fetcher, keyword)` bound to one company. Company-specific APIs have their own module.

**Adding a New Adapter**:
1. Platform already supported? Add one `make_search(...)` line. Otherwise create
   `<company>.py` with `search(fetcher, keyword) -> list[ApiJob]`
2. Register in `ADAPTERS`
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
  roles: []               # e.g., ["software", "hardware", "fpga"]
  levels: []              # e.g., ["junior", "mid", "senior", "lead"]
```

**Matching Logic**: 
- `OR` logic for roles/levels: match any in list
- `OR` logic for locations: match any in list
- If list empty: no filtering applied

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

**Cause**: HTTP fetcher cannot execute JavaScript; Workday/Oracle HCM return shells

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
sqlite3 data/jobs.db "SELECT * FROM jobs WHERE url LIKE '%intel%' LIMIT 5;"

# Enable verbose logging
export PYTHONPATH=src && poetry run python -m job_search_agent.pipeline --verbose

# Inspect specific adapter
poetry run python -c "from src.job_search_agent.adapters import AMD; print(AMD.search.__doc__)"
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

**Last Updated**: 2026-11-24
**Author**: Job Search Agent Team
