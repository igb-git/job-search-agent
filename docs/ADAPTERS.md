# Job Search Agent – Adapter Reference

This document describes each job board adapter: API endpoint, request format, pagination,
data mapping, and known quirks. It is written from the adapter code; if they disagree, the
code is right and this file must be fixed. Consult it before implementing a new adapter.

---

## Adapter Table

| Company | Adapter key | Type | Endpoint | Request |
|---------|-------------|------|----------|---------|
| AMD | `amd` | JSON API | `https://careers.amd.com/api/jobs` | GET, query params, pages 1–10 |
| MediaTek | `mediatek` | tRPC (JSON) | `https://careers.mediatek.com/api/trpc/job.getJobs` | GET, `batch=1&input=<json>`, pages 1–10 |
| Micron | `micron` | Workday (`workday.py`) | `https://micron.wd1.myworkdayjobs.com/wday/cxs/micron/External/jobs` | POST JSON, offset pagination, details per new job |
| Intel | `intel` | Workday (`workday.py`) | `https://intel.wd1.myworkdayjobs.com/wday/cxs/intel/External/jobs` | POST JSON, offset pagination, details per new job |
| NXP | `nxp` | Workday (`workday.py`) | `https://nxp.myworkdayjobs.com/wday/cxs/nxp/careers/jobs` | POST JSON, offset pagination, details per new job |
| Broadcom | `broadcom` | Workday (`workday.py`) | `https://broadcom.wd1.myworkdayjobs.com/wday/cxs/broadcom/External_Career/jobs` | POST JSON, offset pagination, details per new job |
| Realtek | `realtek` | JSON API | `https://recruit.realtek.com/Job/GetFilterList` | POST form data, single request |
| Tencent | `tencent` | JSON API | `https://careers.tencent.com/tencentcareer/api/post/Query` | GET with timestamp, pages 1–10 |
| IBM | `ibm` | ibm.com site search | `https://www-api.ibm.com/search/api/v2` | POST JSON, 100 per page, full text included |
| Texas Instruments | `ti` | Oracle Recruiting Cloud (`oracle_hcm.py`) | `https://edbz.fa.us2.oraclecloud.com/hcmRestApi/resources/latest/recruitingCEJobRequisitions` | GET with finder, offset pagination, details per new job |
| Tenstorrent | `tenstorrent` | Greenhouse (`greenhouse.py`, board `tenstorrent`) | `https://boards-api.greenhouse.io/v1/boards/tenstorrent/jobs?content=true` | One GET per board per run; keyword filtered locally |
| Astera Labs | `asteralabs` | Greenhouse (`greenhouse.py`, board `asteralabs`) | `https://boards-api.greenhouse.io/v1/boards/asteralabs/jobs?content=true` | One GET per board per run; keyword filtered locally |

`sources.txt` lines for these (the third field is the link sent to Telegram; `{id}` = `ApiJob.id`):

```text
AMD | adapter:amd | https://careers.amd.com/careers-home/jobs/{id}
MediaTek | adapter:mediatek | https://careers.mediatek.com/en/jobs/{id}
Micron | adapter:micron | https://micron.wd1.myworkdayjobs.com/External/{id}
Intel | adapter:intel | https://intel.wd1.myworkdayjobs.com/External/{id}
NXP | adapter:nxp | https://nxp.myworkdayjobs.com/careers/{id}
Broadcom | adapter:broadcom | https://broadcom.wd1.myworkdayjobs.com/External_Career/{id}
Realtek | adapter:realtek | https://recruit.realtek.com/Job/JobDetail?jobid={id}
Tencent | adapter:tencent | https://careers.tencent.com/jobdesc.html?postId={id}
IBM | adapter:ibm | https://careers.ibm.com/careers/JobDetail?jobId={id}
Texas Instruments | adapter:ti | https://careers.ti.com/en/sites/CX/job/{id}
Tenstorrent | adapter:tenstorrent | https://job-boards.greenhouse.io/tenstorrent/jobs/{id}
Astera Labs | adapter:asteralabs | https://job-boards.greenhouse.io/asteralabs/jobs/{id}
```

---

## The Adapter Contract

Defined in `adapters/base.py`; registered in `adapters/__init__.py`.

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
  set `location=None` and mention it in the description instead (see AMD).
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
  download once per run and cache it (see Greenhouse).

### Fetcher API

```python
fetcher.fetch(url, headers=None, method="GET", data=None, json_body=None) -> FetchResult
# data:      dict, sent as form data (POST)
# json_body: str (already serialized JSON), sent as the raw POST body; set Content-Type yourself
# FetchResult: url, final_url, status_code, text
```

The fetcher waits `limits.delay_seconds` between requests to the same host, retries
temporary failures (3 attempts, honours `Retry-After` up to 60 s), rejects responses over
5 MB, and raises `FetchError` when it gives up.

---

## AMD Careers (`amd.py`)

**Source URL**: `https://careers.amd.com`  
**Adapter Key**: `amd`

### Endpoint

```
GET https://careers.amd.com/api/jobs?keywords=<kw>&sortBy=relevance&page=<n>&limit=100
```

Headers: `Accept: application/json`. No authentication.

### Pagination

- 100 jobs/page, `page` starts at **1**, at most 10 pages (1,000 jobs).
- Stops on an empty page, a page with nothing new, or when `len(found) >= totalCount`.

### Response and Mapping

```python
{
  "totalCount": 123,
  "jobs": [
    {"data": {                       # each job is wrapped in "data"
      "slug": "12345", "req_id": "12345",
      "title": "...",
      "full_location": "...", "city": "...", "state": "...", "country": "...",
      "multipleLocations": false,
      "description": "<html>", "responsibilities": "<html>", "qualifications": "<html>"
    }}
  ]
}
```

- `id`: `slug`, else `req_id`
- `title`: `title`
- `location`: `full_location` (or `city, state`), with `country` appended if missing
- `description`: `description`, `responsibilities`, `qualifications` through `html_to_text`,
  dropping a section already contained in another

### Quirks

- If `multipleLocations` is true, only one location is given: `location` is set to `None`
  (so the country filter cannot wrongly reject it) and a "Primary location: …" note is
  added to the description.
- `AdapterError` if the response is not a dict with a `jobs` list.

---

## MediaTek Careers (`mediatek.py`)

**Source URL**: `https://careers.mediatek.com`  
**Adapter Key**: `mediatek`

### Endpoint

tRPC batch call, sent as a **GET** with the JSON payload URL-encoded in `input`:

```
GET https://careers.mediatek.com/api/trpc/job.getJobs?batch=1&input=<url-encoded JSON>
```

```json
{"0": {"json": {
  "locales": "en_US",
  "page": 1,
  "jobQueryInfo": {"keywords": ["<keyword>"], "relation": "AND"},
  "filters": {"categorys": [], "workExperiences": [], "locations": [], "programs": []},
  "sortBy": "publishedDate", "order": "DESC",
  "limit": 50
}}}
```

Headers: `Accept: application/json`. No authentication.

### Pagination

- 50 jobs/page, `page` starts at **1**, at most 10 pages (500 jobs), newest first.
- Stops on an empty page, a page with nothing new, or at `pagination.total_items`.

### Response and Mapping

```python
[                                    # a list: one entry per batched call
  {"result": {"data": {"json": {
    "jobs": [
      {"id": "abc", "title": "...", "jobPostStatus": "posted",
       "location": "...",                              # sometimes absent
       "properties": {"location": {"code": "Hsinchu", "label": "..."}},
       "description": "..."}
    ],
    "pagination": {"total_items": 42}
  }}}}
]
```

- `id`: `id` (string); `title`: `title`
- `location`: top-level `location`, else `properties.location.code` / `.label`, whichever
  contains letters (the two fields look swapped in the API)
- `description`: `description` as given

### Quirks

- Jobs whose `jobPostStatus` is not `posted` are skipped.
- An entry with an `error` key raises `AdapterError` with the API's message.

---

## Workday Sites (`workday.py`)

**Backend**: Workday (`<host>.myworkdayjobs.com`), public JSON API, no login  
**Sites registered**:

| Company | Adapter key | Host | Tenant | Site | Careers page |
|---------|-------------|------|--------|------|--------------|
| Micron | `micron` | `micron.wd1.myworkdayjobs.com` | `micron` | `External` | `https://micron.wd1.myworkdayjobs.com/External` |
| Intel | `intel` | `intel.wd1.myworkdayjobs.com` | `intel` | `External` | `https://intel.wd1.myworkdayjobs.com/External` |
| NXP | `nxp` | `nxp.myworkdayjobs.com` | `nxp` | `careers` | `https://nxp.myworkdayjobs.com/careers` |
| Broadcom | `broadcom` | `broadcom.wd1.myworkdayjobs.com` | `broadcom` | `External_Career` | `https://broadcom.wd1.myworkdayjobs.com/External_Career` |

```python
"intel": workday.make_search("intel.wd1.myworkdayjobs.com", "intel", "External"),
```
```text
Intel | adapter:intel | https://intel.wd1.myworkdayjobs.com/External/{id}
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
  keeps the first page's value. (The old `micron.py` read it on every page and stopped
  after 40 jobs.)
- Stops on an empty page, a page with nothing new, a short page, or at the total.

### Search Response and Mapping

```python
{"total": 102,                                   # first page only
 "jobPostings": [{"title": "...",
                  "externalPath": "/job/Malaysia-Penang/CPU-HVM-Functional-Test-Verification-Engineer_JR0288731",
                  "locationsText": "Malaysia, Penang",       # or "2 Locations"
                  "postedOn": "Posted 16 Days Ago",
                  "bulletFields": ["JR0288731"]}]}
```

- `id`: `externalPath` without the leading `/`, e.g. `job/Malaysia-Penang/..._JR0288731`.
  Detail requests and public links both need the full path; short forms like
  `job/JR0288731` return 404.
- `title`: `title`
- `location`: `locationsText`, or `None` when it is "N Locations" (says nothing about the
  country, so the location filter must not use it)
- `description`: `None`, with `fetch_description` set (see below)

### Details (`fetch_description`)

```python
{"jobPostingInfo": {"title": "...", "jobDescription": "<html>",
                    "location": "US, California, Santa Clara",
                    "additionalLocations": ["US, California, Folsom", "US, Oregon, Hillsboro"],
                    "country": {"descriptor": "United States of America"},
                    "timeType": "Full time", "jobReqId": "JR0288189",
                    "externalUrl": "https://intel.wd1.myworkdayjobs.com/External/job/..."}}
```

Description text: `Locations: <location>; <additional...>`, `Country: ...`, `Time type: ...`,
then `jobDescription` through `html_to_text`.

### Adding a Workday Company

1. Open the company's job search. The address is `https://<host>/<site>` or
   `https://<host>/en-US/<site>`. The tenant is usually the first part of the host.
2. Check it: `curl -s -X POST "https://<host>/wday/cxs/<tenant>/<site>/jobs" -H 'Content-Type: application/json' -d '{"appliedFacets":{},"limit":1,"offset":0,"searchText":""}'`.
   HTTP 422 usually means a wrong host (NXP works only on `nxp.myworkdayjobs.com`, not `wd1`/`wd3`/`wd5`).
3. Add `"<key>": workday.make_search("<host>", "<tenant>", "<site>")` to `ADAPTERS`.
4. Add `<Company> | adapter:<key> | https://<host>/<site>/{id}` to `sources.txt`.
5. Add a row to the "Sites registered" table above and to the Adapter Table.

### Quirks

- Each new job costs one extra request. With `delay_seconds: 3`, 100 new jobs add about
  5 minutes to a run. Known jobs cost nothing extra.
- Search counts on 2026-12-05 (UVM / verilog / RTL / RISC): Micron 46/183/103/2,
  Intel 102/219/186/191, NXP 55/97/115/114, Broadcom 34/89/73/1. The first runs hit the
  100-per-source limit.
- The site name is not always `External`: Broadcom's is `External_Career`. Copy it from
  the job search address (a `?q=...` query on it can be ignored).
- `micron.py` was replaced by this module. Its links (`careers.micron.com/{id}`) returned 404.

---

## Realtek Careers (`realtek.py`)

**Source URL**: `https://recruit.realtek.com`  
**Adapter Key**: `realtek`

### Endpoint

```
POST https://recruit.realtek.com/Job/GetFilterList
keyword=<keyword>&job_location=&xp=-1&job_type_id=        (form data, via data=)
```

Headers: `Accept: application/json`, `X-Requested-With: XMLHttpRequest`,
`Referer: https://recruit.realtek.com/Job/Search?lang=en`,
`Content-Type: application/x-www-form-urlencoded; charset=utf-8`.

### Pagination

None: one request returns every match. Results are deduplicated by ID.

### Response and Mapping

```python
{"Pass": true,
 "Data": [{"JobOppId": "12345", "JobTitle": "...", "Location": "Hsinchu",
           "JobType": "...", "Degree": "...", "Exp": "..."}]}
```

- `id`: `JobOppId` (used in `JobDetail?jobid=`)
- `title`: `JobTitle`; `location`: `Location`
- `description`: `Category: JobType`, `Education: Degree`, `Experience: Exp` lines

### Quirks

- `AdapterError` unless `Pass` is `true` and `Data` is a list.
- No full description: scoring works from metadata only.
- Some postings are in Chinese.

---

## Tencent Careers (`tencent.py`)

**Source URL**: `https://careers.tencent.com`  
**Adapter Key**: `tencent`

### Endpoint

```
GET https://careers.tencent.com/tencentcareer/api/post/Query?{params}
```

| Parameter | Value |
|-----------|-------|
| `timestamp` | current time in ms |
| `keyword` | search keyword |
| `pageIndex` | page, starting at 1 |
| `pageSize` | 50 |
| `language` | `en-us` |
| `area` | `us` |
| `countryId`, `cityId`, `bgIds`, `productId`, `categoryId`, `parentCategoryId`, `attrId` | empty |

Headers: `Accept: application/json`. No authentication.

### Pagination

- 50 jobs/page, at most 10 pages (500 jobs).
- Stops on an empty page, a page with nothing new, or when `len(found) >= Data.Count`.

### Response and Mapping

```python
{"Code": 200,
 "Data": {"Count": 100,
          "Posts": [{"PostId": "...", "RecruitPostName": "...", "LocationName": "Shenzhen",
                     "CountryName": "China", "BGName": "...", "ProductName": "...",
                     "CategoryName": "...", "RequireWorkYearsName": "...",
                     "Responsibility": "...", "Requirement": "...", "IsValid": true}]}}
```

- `id`: `PostId`; `title`: `RecruitPostName`
- `location`: `LocationName, CountryName` (country omitted if equal to the city)
- `description`: business group, product, category and experience lines, then the
  responsibilities and requirements texts

### Quirks

- Posts with `IsValid: false` are skipped.
- `AdapterError` (with the API's `Code`) if `Data` is missing.
- The list text is a summary; there is no separate detail request.

---

## Greenhouse Job Boards (`greenhouse.py`)

**Backend**: Greenhouse Job Board API (public, no authentication)  
**Boards registered**:

| Company | Adapter key | Board | Careers page |
|---------|-------------|-------|--------------|
| Tenstorrent | `tenstorrent` | `tenstorrent` | `https://tenstorrent.com/careers` |
| Astera Labs | `asteralabs` | `asteralabs` | `https://www.asteralabs.com/careers/` |

One module serves every Greenhouse company. Each is registered in `adapters/__init__.py`:

```python
"tenstorrent": greenhouse.make_search("tenstorrent"),
"asteralabs": greenhouse.make_search("asteralabs"),
```

and listed in `sources.txt` as:

```text
Tenstorrent | adapter:tenstorrent | https://job-boards.greenhouse.io/tenstorrent/jobs/{id}
```

### Adding a Greenhouse Company

1. Find the board name: search the careers page HTML for `greenhouse.io`. It appears as
   - job links: `job-boards.greenhouse.io/<board>/jobs/<id>` or `boards.greenhouse.io/<board>`
     (Tenstorrent), or
   - the embedded board script: `boards.greenhouse.io/embed/job_board/js?for=<board>`
     (Astera Labs). The board name is the `for=` value.
2. Check it answers: `curl -s "https://boards-api.greenhouse.io/v1/boards/<board>/jobs" | head -c 300`
   (a wrong board gives HTTP 404).
3. Add `"<key>": greenhouse.make_search("<board>")` to `ADAPTERS`.
4. Add `<Company> | adapter:<key> | https://job-boards.greenhouse.io/<board>/jobs/{id}` to `sources.txt`.
5. Add a row to the "Boards registered" table above, and to the Adapter Table.
6. Check the company's shared intro: if it contains one of your keywords and is not in one
   of the `BOILERPLATE_CLASSES` divs, every job will match that keyword.

### Endpoint

```
GET https://boards-api.greenhouse.io/v1/boards/<board>/jobs?content=true
```

`content=true` includes the full description of every job. Without it only metadata is
returned. Headers: `Accept: application/json`.

### Pagination

- **None**: every open job comes back in one response (Tenstorrent: ~140 jobs, ~1.1 MB).
- **No keyword search**: Greenhouse cannot filter by keyword, so the adapter downloads each
  board **once per run** (module-level `_cache`, keyed by board) and filters locally for
  each keyword.

### Response and Mapping (example: Tenstorrent)

```python
{
  "meta": {"total": 140},
  "jobs": [
    {
      "id": 5233854007,
      "title": "Accounting Manager ",          # may have trailing spaces
      "location": {"name": "Austin, Texas, United States; Santa Clara, California, United States"},
      "content": "&lt;div class=&quot;content-intro&quot;&gt;...",  # HTML, entity-escaped
      "departments": [{"name": "Operations: Finance", ...}],
      "absolute_url": "https://job-boards.greenhouse.io/tenstorrent/jobs/5233854007",
      ...
    }
  ]
}
```

- `id`: `str(id)` (used in `job-boards.greenhouse.io/<board>/jobs/{id}`)
- `title`: `title`, whitespace-normalized
- `location`: `location.name` as-is (`;`-separated places, handled by the filter)
- `description`: `Department: ...` line + `content` (unescaped, then `html_to_text`)

### Keyword Matching

- Case-insensitive, whole-word match (`(?<!\w)kw(?!\w)`) against title + department
  names + description.
- Title-only matching is not enough: on Tenstorrent's board, `UVM` and `verilog` never
  appear in titles (0 hits) but appear in 15 and 10 descriptions.
- Greenhouse's shared blocks `div.content-intro`, `div.content-conclusion` and
  `div.content-pay-transparency` are **removed before matching**. Tenstorrent's intro
  mentions "RISC-V", so without this the keyword `RISC` matched all 140 jobs (50 after).
  The blocks are kept in the description sent to the LLM.

### Quirks

- Content is HTML-entity-escaped (`&lt;div&gt;`); it is unescaped before parsing.
- Locations of multi-place jobs are `;`-separated, which the country filter handles.
- **Astera Labs**: 183 jobs (2026-12-05). The intro mentions none of the configured
  keywords, so matches come from the job text itself.
- **Tenstorrent**: `careers.tenstorrent.com` does **not** exist (DNS failure). An earlier
  adapter guessed that domain and never worked. The careers page embeds the board
  `tenstorrent`.

---

## IBM Careers (`ibm.py`)

**Source URL**: `https://www.ibm.com/careers/search`  
**Adapter Key**: `ibm`  
**Backend**: ibm.com's general site-search service (not a job board platform)

### Endpoint

The careers page sets `careerSearchAppId = {appid: 'careers'}` and
`careerSearchScope = {scopeid: 'careers2'}`; its search box sends:

```
POST https://www-api.ibm.com/search/api/v2
{"appId": "careers", "scopes": ["careers2"],
 "query": {"bool": {"must": [{"simple_query_string": {"query": "<kw>",
           "fields": ["keywords^1", "body^1", "url^2", "description^2", "h1s_content^2", "title^3", "field_text_01"]}}]}},
 "size": 100, "from": <page * 100>,
 "sort": [{"_score": "desc"}, {"pageviews": "desc"}],
 "lang": "zz", "localeSelector": {}, "sm": {"query": "<kw>", "lang": "zz"},
 "_source": ["url", "title", "body", ...]}
```

Headers: `Accept`/`Content-Type: application/json`, `Origin: https://www.ibm.com`. No login.
`_source` must be a list of field names: `true` is rejected (HTTP 400).

### Pagination

- 100 per page, at most 5 pages. Stops on an empty or short page, a page with nothing new,
  or at `hits.total.value`. Totals are small (5–14 per keyword on 2026-12-05).

### Response and Mapping

```python
{"hits": {"total": {"value": 14},
          "hits": [{"_source": {
              "url": "https://careers.ibm.com/careers/JobDetail?jobId=136157",
              "title": "Logic Design Engineer",
              "body": "...full job text...",          # plain text, 2,000–7,500 chars
              "field_text_01": 136157,               # job ID
              "field_keyword_08": "Infrastructure & Technology",  # business unit
              "field_keyword_17": "Hybrid",          # work arrangement
              "field_keyword_18": "Professional",    # level
              "field_keyword_19": "Bangalore, IN"}}]}}  # or "Multiple Cities"
```

- `id`: `field_text_01`; `title`: `title`
- `location`: `field_keyword_19` ("City, CC" with a two-letter country code), or `None` for
  "Multiple Cities". The country filter reads the codes correctly ("Markham, CA" is not
  California; "Austin, US" is blocked when the US is blocked).
- `description`: business unit, work arrangement and level lines, then `body`

### Quirks

- Hits whose URL is not a `JobDetail` page are skipped (the scope holds only jobs today).
- `careers.ibm.com` job pages answer scripts with an AWS WAF challenge (HTTP 202,
  `x-amzn-waf-action: challenge`). Browsers pass it, so Telegram links work; the adapter
  never downloads them.

---

## Oracle Recruiting Cloud Sites (`oracle_hcm.py`)

**Backend**: Oracle HCM Fusion Cloud (Oracle Recruiting Cloud) public REST API, no login  
**Sites registered**:

| Company | Adapter key | Host | Site number | Careers page |
|---------|-------------|------|-------------|--------------|
| Texas Instruments | `ti` | `edbz.fa.us2.oraclecloud.com` | `CX` | `https://careers.ti.com/en/sites/CX/jobs` |

```python
"ti": oracle_hcm.make_search("edbz.fa.us2.oraclecloud.com", "CX"),
```
```text
Texas Instruments | adapter:ti | https://careers.ti.com/en/sites/CX/job/{id}
```

### Endpoints

```
GET https://<host>/hcmRestApi/resources/latest/recruitingCEJobRequisitions
    ?onlyData=true&expand=requisitionList.secondaryLocations
    &finder=findReqs;siteNumber=<site>,keyword="<kw>",limit=25,offset=<n>,sortBy=RELEVANCY

GET https://<host>/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails
    ?expand=all&onlyData=true&finder=ById;Id="<id>",siteNumber=<site>
```

Header: `Accept: application/json`. No session, cookies or token (the older note that TI
"requires session management" was wrong). Text values in a finder are double-quoted.

### Pagination

- 25 per page (`limit`/`offset` inside the finder), at most 10 pages.
- `items[0].TotalJobsCount` is correct on every page. Stops on an empty or short page, a page
  with nothing new, or at the total.

### Search Response and Mapping

```python
{"items": [{"TotalJobsCount": 36,
            "requisitionList": [{"Id": "25018083", "Title": "Senior Mixed Signal DV Engineer",
                                 "PrimaryLocation": "Bengaluru, Karnataka, India",
                                 "PrimaryLocationCountry": "IN",
                                 "secondaryLocations": [{"Name": "..."}],
                                 "ShortDescriptionStr": null, ...}]}]}
```

- `id`: `Id`; `title`: `Title`
- `location`: `PrimaryLocation` plus `secondaryLocations[].Name`, `;`-separated
- `description`: `None`, with `fetch_description` set (details are downloaded for new jobs only)

### Details (`fetch_description`)

`items[0]` of the details response. Used, through `html_to_text`: `ExternalDescriptionStr`,
`ExternalResponsibilitiesStr` (empty for TI), `ExternalQualificationsStr`. Left out because
they are the same for every job: `CorporateDescriptionStr` ("Why TI?") and
`OrganizationDescriptionStr` (legal notice).

### Adding an Oracle Recruiting Cloud Company

1. The careers address looks like `https://<careers domain>/en/sites/<site number>/jobs`
   (TI: `CX`), often with `hcmUI/CandidateExperience` in it.
2. Find the API host in the careers page HTML: `<id>.fa.<region>.oraclecloud.com`.
3. Check it: `curl -s "https://<host>/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList&finder=findReqs;siteNumber=<site>,limit=1" | head -c 300`
4. Add `"<key>": oracle_hcm.make_search("<host>", "<site>")` to `ADAPTERS`.
5. Add `<Company> | adapter:<key> | https://<careers domain>/en/sites/<site>/job/{id}` to
   `sources.txt`, and open one real link to check it.

### Quirks

- Search counts on 2026-12-05 (UVM / verilog / RTL / RISC): TI 17/36/38/2.
- Each new job costs one extra request, like Workday.

---

## Adapter Implementation Checklist

### 1. Research the Source

- [ ] Look for a hosted job board (ATS) in the careers page HTML: `greenhouse.io`,
      `lever.co`, `ashbyhq.com`, `myworkdayjobs.com`, `smartrecruiters`
- [ ] Otherwise find the internal API: browser dev tools → Network → Fetch/XHR, search a keyword
- [ ] **Call the endpoint for real** (curl) and save a sample response. Never guess an
      endpoint or field names from another adapter
- [ ] Note required headers, request format (GET params, form data, JSON body) and pagination

### 2. Create Adapter Module

- [ ] Greenhouse board, Workday site or Oracle Recruiting Cloud site? No module needed: see
      "Adding a Greenhouse Company", "Adding a Workday Company" or "Adding an Oracle Recruiting
      Cloud Company"
- [ ] Create `src/job_search_agent/adapters/<company>.py`, using `amd.py` as the model
- [ ] Define `ENDPOINT`, `JSON_HEADERS`, and `PAGE_SIZE` / `MAX_PAGES` if paginated
- [ ] Implement `_parse_job(raw) -> ApiJob | None` (return `None` for unusable entries)
- [ ] Implement `_get_page(...)` that raises `AdapterError` on non-JSON or wrong shape
- [ ] Implement `search(fetcher, keyword) -> list[ApiJob]` with deduplication by ID
- [ ] Description only in `ApiJob.description`; do **not** call `job_text()`

### 3. Register the Adapter

- [ ] Add the import and the `ADAPTERS` entry in `src/job_search_agent/adapters/__init__.py`

### 4. Add to sources.txt

- [ ] `<Company> | adapter:<key> | <posting URL with {id}>`, and open one real link to check it

### 5. Test and Document

- [ ] Call the adapter directly for each keyword (see AGENTS.md → Debugging Tips)
- [ ] Run `--check-config`, then `--check-sources`
- [ ] Add a section to this document and a row to the Adapter Table
- [ ] Update the adapter lists in `README.md` (leave `sources.example.txt` unchanged)

### 6. Data Quality Assessment

- [ ] Descriptions are complete enough for LLM scoring
- [ ] Locations include a country the filter can recognise
- [ ] IDs are unique and build working links
- [ ] Pagination retrieves all matches (compare with the site's own count)

---

## Common Adapter Patterns

### Request Styles

| Style | Adapters | Fetcher call |
|-------|----------|--------------|
| GET with query params | AMD, Tencent, Greenhouse, Oracle HCM | `fetch(url, headers=...)` |
| GET with JSON in a param (tRPC) | MediaTek | `fetch(url_with_input, headers=...)` |
| POST form data | Realtek | `fetch(url, method="POST", data=dict)` |
| POST JSON | Workday, IBM | `fetch(url, method="POST", json_body=json.dumps(body))` |

### Pagination Strategies

| Strategy | Adapters |
|----------|----------|
| Page number from 1 | AMD, MediaTek, Tencent |
| Offset | Workday, IBM, Oracle HCM |
| Single request, server-side search | Realtek |
| Single request, everything, client-side search | Greenhouse |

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
5. Implement it as an adapter (like AMD/MediaTek)

### Option B: Park as a Commented Source

```text
# Ampere Computing | https://careers.amperecomputing.com/search/jobs?q={query} (Cloudflare-protected, JS-rendered)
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

**Last Updated**: 2026-12-05
