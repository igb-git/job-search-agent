# Job Search Agent – Adapter Reference

This document describes each job board adapter: API endpoint, request format, pagination,
data mapping, and known quirks. It is written from the adapter code; if they disagree, the
code is right and this file must be fixed. Consult it before implementing a new adapter.

---

## Adapter Table

| Company | Adapter key | Type | Endpoint | Request |
|---------|-------------|------|----------|---------|
| Adobe (example) | `adobe` | Workday (`workday.py`) | `https://adobe.wd5.myworkdayjobs.com/wday/cxs/adobe/external_experienced/jobs` | POST JSON, offset pagination, details per new job |

`sources.txt` line (the third field is the link sent to Telegram; `{id}` = `ApiJob.id`):

```text
Adobe | adapter:adobe | https://adobe.wd5.myworkdayjobs.com/external_experienced/{id}
```

---

## The Adapter Contract

Defined in `adapters/base.py`; registered in `adapters/extra.py` (your own) or `adapters/__init__.py`.

```python
@dataclass(frozen=True)
class ApiJob:
    id: str                   # the company's own job ID, used to build the posting URL
    title: str
    location: str | None      # several places may be separated by ';' or '|'
    description: str | None   # plain text, job description only
    fetch_description: Callable[[Fetcher], str | None] | None = None  # optional, see below

def search(fetcher: Fetcher, keyword: str) -> list[ApiJob]: ...
```

- **`description` holds only the job text.** The pipeline calls `job_text(job, company)`
  itself, which adds the `Title / Company / Location` header and truncates to
  `DEFAULT_MAX_CHARS` (12,000). Do not call `job_text` inside an adapter.
- Convert HTML with `html_to_text()` from `base.py` (it also unescapes `&lt;div&gt;`-style
  double-escaped HTML).
- **`location`**: `JobFilter.check_location` blocks a job only if every `;`/`|`-separated place
  is in a blocked country. If the API gives only one location for a multi-location job,
  set `location=None` and mention it in the description instead.
- **Errors**: `_parse_job` returns `None` for unusable entries. Raise `AdapterError` only when
  the response as a whole is not JSON or has the wrong shape. The pipeline catches only
  `FetchError` and `AdapterError`; any other exception aborts the whole run.
- **Pagination**: deduplicate by ID (`found.setdefault(job.id, job)`), stop on an empty page,
  on a page that adds nothing new (protects against APIs that ignore the page parameter),
  or when the API's total is reached.
- **Lazy descriptions**: if search results carry no description and each job needs its own
  request (Workday), leave `description=None` and set `fetch_description` to a function
  that downloads it. The pipeline calls it only for jobs not yet in the database that pass
  the location filter, at most `MAX_DESCRIPTION_FETCHES_PER_SOURCE` (100) per source per
  run; skipped or failed jobs are not stored and come back on the next run.
- **IDs may contain `/`** (the pipeline URL-quotes the ID but keeps `/`); Workday IDs are paths.
- `search()` is called **once per keyword**. If the API cannot search and returns everything,
  download once per run and cache it.

### Fetcher API

```python
fetcher.fetch(url, headers=None, method="GET", data=None, json_body=None) -> FetchResult
# data:      dict, sent as form data (POST)
# json_body: str (already serialized JSON), sent as the raw POST body; set Content-Type yourself
# FetchResult: url, final_url, status_code, text
```

The fetcher waits `limits.delay_seconds` between requests to the same host, retries
temporary failures (3 attempts, honours `Retry-After` up to 60 s), rejects responses over
5 MB, and raises `FetchError` when it gives up. If the site never answered (timeouts,
connection errors), the error has `unreachable=True` and the pipeline skips that source's
remaining keywords for the run.

---

## Workday Sites (`workday.py`)

**Backend**: Workday (`<host>.myworkdayjobs.com`), public JSON API, no login  
**Sites registered**:

| Company | Adapter key | Host | Tenant | Site | Careers page |
|---------|-------------|------|--------|------|--------------|
| Adobe | `adobe` | `adobe.wd5.myworkdayjobs.com` | `adobe` | `external_experienced` | `https://adobe.wd5.myworkdayjobs.com/external_experienced` |

```python
"adobe": workday.make_search("adobe.wd5.myworkdayjobs.com", "adobe", "external_experienced"),
```

### Endpoints

```
POST https://<host>/wday/cxs/<tenant>/<site>/jobs
{"appliedFacets": {}, "limit": 20, "offset": <page * 20>, "searchText": "<keyword>"}

GET  https://<host>/wday/cxs/<tenant>/<site>/<externalPath>          (one job's details)
```

Headers: `Accept: application/json`, `Content-Type: application/json`, and
`Referer: https://<host>/<site>` for the search. No cookies, session or special User-Agent.

### Pagination

- 20 jobs/page (Workday's maximum), `offset = page * 20`, at most 10 pages (200 jobs per keyword).
- **`total` is only correct on the first page; later pages return `total: 0`.** The adapter
  keeps the first page's value.
- Stops on an empty page, a page with nothing new, a short page, or at the total.

### Search Response and Mapping

```python
{"total": 102,                                   # first page only
 "jobPostings": [{"title": "...",
                  "externalPath": "/job/Dublin/Financial-Accountant_R174037",
                  "locationsText": "Dublin",       # or "2 Locations"
                  "postedOn": "Posted 16 Days Ago",
                  "bulletFields": ["R174037"]}]}
```

- `id`: `externalPath` without the leading `/`, e.g. `job/Dublin/Financial-Accountant_R174037`.
  Detail requests and public links both need the full path; short forms like
  `job/R174037` return 404.
- `title`: `title`
- `location`: `locationsText`, or `None` when it is "N Locations" (says nothing about the
  country, so the location filter must not use it)
- `description`: `None`, with `fetch_description` set (see below)

### Details (`fetch_description`)

```python
{"jobPostingInfo": {"title": "...", "jobDescription": "<html>",
                    "location": "Dublin",
                    "additionalLocations": ["Cork", "Galway"],
                    "country": {"descriptor": "Ireland"},
                    "timeType": "Full time", "jobReqId": "R174037",
                    "externalUrl": "https://adobe.wd5.myworkdayjobs.com/external_experienced/job/..."}}
```

Description text: `Locations: <location>; <additional...>`, `Country: ...`, `Time type: ...`,
then `jobDescription` through `html_to_text`.

### Adding a Workday Company

1. Open the company's job search. The address is `https://<host>/<site>` or
   `https://<host>/en-US/<site>`. The tenant is usually the first part of the host.
2. Check it: `curl -s -X POST "https://<host>/wday/cxs/<tenant>/<site>/jobs" -H 'Content-Type: application/json' -d '{"appliedFacets":{},"limit":1,"offset":0,"searchText":""}'`.
   HTTP 422 usually means a wrong host: it can have `wd1`, `wd3`, `wd5` or no such part at all.
3. Add `"<key>": workday.make_search("<host>", "<tenant>", "<site>")` to `EXTRA_ADAPTERS` in `adapters/extra.py`.
4. Add `<Company> | adapter:<key> | https://<host>/<site>/{id}` to `sources.txt`.

### Quirks

- Each new job costs one extra request. With `delay_seconds: 3`, 100 new jobs add about
  5 minutes to a run. Known jobs cost nothing extra.
- The site name is often, but not always, `External`. Copy it from the job search address (a
  `?q=...` query on it can be ignored).

---

## Adapter Implementation Checklist

### 1. Research the Source

- [ ] Look for a hosted job board (ATS) in the careers page HTML, such as
      `myworkdayjobs.com`
- [ ] Otherwise find the internal API: browser dev tools → Network → Fetch/XHR, search a keyword
- [ ] **Call the endpoint for real** (curl) and save a sample response. Never guess an
      endpoint or field names from another adapter
- [ ] Note required headers, request format (GET params, form data, JSON body) and pagination

### 2. Create Adapter Module

- [ ] Workday site? No module needed: see "Adding a Workday Company"
- [ ] Create `src/job_search_agent/adapters/<company>.py`, using `workday.py` as the model
- [ ] Define `ENDPOINT`, `JSON_HEADERS`, and `PAGE_SIZE` / `MAX_PAGES` if paginated
- [ ] Implement `_parse_job(raw) -> ApiJob | None` (return `None` for unusable entries)
- [ ] Implement `_get_page(...)` that raises `AdapterError` on non-JSON or wrong shape
- [ ] Implement `search(fetcher, keyword) -> list[ApiJob]` with deduplication by ID
- [ ] Description only in `ApiJob.description`; do **not** call `job_text()`

### 3. Register the Adapter

- [ ] Add the import and the `EXTRA_ADAPTERS` entry in `src/job_search_agent/adapters/extra.py`

### 4. Add to sources.txt

- [ ] `<Company> | adapter:<key> | <posting URL with {id}>`, and open one real link to check it

### 5. Test and Document

- [ ] Call the adapter directly for each keyword (see AGENTS.md → Debugging Tips)
- [ ] Run `--check-config`, then `--check-sources`
- [ ] Add a section to this document and a row to the Adapter Table

### 6. Data Quality Assessment

- [ ] Descriptions are complete enough for LLM scoring
- [ ] Locations include a country the filter can recognise
- [ ] IDs are unique and build working links
- [ ] Pagination retrieves all matches (compare with the site's own count)

---

## Common Adapter Patterns

### Request Styles

| Style | Fetcher call |
|-------|--------------|
| GET with query params | `fetch(url, headers=...)` |
| POST form data | `fetch(url, method="POST", data=dict)` |
| POST JSON (Workday) | `fetch(url, method="POST", json_body=json.dumps(body))` |

### Pagination Strategies

- Page number or offset (Workday): stop on an empty page, a page with nothing new, or the total.
- Single request that returns everything: filter by keyword locally and cache the download.

### Error Handling

```python
def _get_page(fetcher: Fetcher, keyword: str, page: int) -> dict:
    result = fetcher.fetch(_request_url(keyword, page), headers=JSON_HEADERS)
    try:
        data = json.loads(result.text)
    except ValueError:
        raise AdapterError("<Company> returned something that is not JSON. The site may have changed.") from None
    if not isinstance(data, dict) or not isinstance(data.get("jobs"), list):
        raise AdapterError("<Company> returned an unexpected response shape.")
    return data
```

---

## JavaScript-Rendered Sources Without a Usable API

### Option A: Reverse-Engineer the Internal API

1. Open browser dev tools → Network → Fetch/XHR
2. Search a keyword on the job site
3. Find the request that returns the job list as JSON
4. Replicate it with the same method, headers and body
5. Implement it as an adapter

### Option B: Park as a Commented Source

```text
# Example Company | https://careers.example.com/search/jobs?q={query} (Cloudflare-protected, JS-rendered)
```

### Option C: JS Runner Integration (not implemented)

Playwright/Selenium could render the page and extract jobs: slower and heavier, but works for
pure-JS sites.

---

## Maintenance Notes

Job boards change their APIs. Watch for:

- **"query failed" warnings** in the run log: the adapter raised `FetchError`/`AdapterError`
- **"no jobs returned for any keyword"** warnings in Telegram: endpoint or shape changed
- **HTTP 403/401/429**: headers changed or the site is rate-limiting; raise `delay_seconds`

Run `--check-sources` after changing an adapter and from time to time to catch breakage.

---

**Last Updated**: 2027-01-01
