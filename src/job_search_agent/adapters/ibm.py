"""IBM careers (ibm.com/careers/search), read through IBM's own site-search API.

The careers page is JavaScript-rendered. Its search box queries ibm.com's general
search service with appId "careers" and scope "careers2" (both set in the page HTML).
Each hit already has the full job text, so no per-job request is needed.
"""

from __future__ import annotations

import json

from ..fetcher import Fetcher
from .base import AdapterError, ApiJob, html_to_text

ENDPOINT = "https://www-api.ibm.com/search/api/v2"
PAGE_SIZE = 100
MAX_PAGES = 5  # safety limit: 500 jobs per keyword
HEADERS = {
    "Accept": "application/json",
    "Content-Type": "application/json",
    "Origin": "https://www.ibm.com",
    "Referer": "https://www.ibm.com/careers/search",
}
SOURCE_FIELDS = [
    "url", "title", "body", "description", "dcdate",
    "field_text_01",     # job ID
    "field_keyword_08",  # business unit, e.g. "Infrastructure & Technology"
    "field_keyword_17",  # work arrangement: Hybrid, Remote, On-site
    "field_keyword_18",  # level: Professional, Entry Level, ...
    "field_keyword_19",  # location: "Bangalore, IN", "Austin, US" or "Multiple Cities"
]
INFO_FIELDS = (
    ("Business unit", "field_keyword_08"),
    ("Work arrangement", "field_keyword_17"),
    ("Level", "field_keyword_18"),
)


def _text(value: object) -> str:
    return " ".join(value.split()) if isinstance(value, str) else ""


def _body(keyword: str, page: int) -> str:
    body = {
        "appId": "careers",
        "scopes": ["careers2"],
        "query": {"bool": {"must": [{"simple_query_string": {
            "query": keyword,
            "fields": ["keywords^1", "body^1", "url^2", "description^2",
                       "h1s_content^2", "title^3", "field_text_01"],
        }}]}},
        "size": PAGE_SIZE,
        "from": page * PAGE_SIZE,
        "sort": [{"_score": "desc"}, {"pageviews": "desc"}],
        "lang": "zz",
        "localeSelector": {},
        "sm": {"query": keyword, "lang": "zz"},
        "_source": SOURCE_FIELDS,
    }
    return json.dumps(body, separators=(",", ":"))


def _parse_job(raw: object) -> ApiJob | None:
    item = raw.get("_source") if isinstance(raw, dict) else None
    if not isinstance(item, dict):
        return None
    job_id = str(item.get("field_text_01") or "").strip()
    title = _text(item.get("title"))
    if not job_id or not title or "JobDetail" not in str(item.get("url", "")):
        return None  # not a job posting

    location = _text(item.get("field_keyword_19"))
    if location.lower() == "multiple cities":
        location = ""  # says nothing about the country; the job text names the places

    lines = []
    for label, key in INFO_FIELDS:
        value = _text(item.get(key))
        if value:
            lines.append(f"{label}: {value}")
    body = item.get("body") or item.get("description")
    body = body if isinstance(body, str) else ""
    body = html_to_text(body) if "<" in body else body.strip()
    description = "\n".join(lines) + ("\n\n" + body if body else "")

    return ApiJob(
        id=job_id,
        title=title,
        location=location or None,
        description=description.strip() or None,
    )


def _get_page(fetcher: Fetcher, keyword: str, page: int) -> dict:
    result = fetcher.fetch(ENDPOINT, headers=HEADERS, method="POST", json_body=_body(keyword, page))
    try:
        data = json.loads(result.text)
    except ValueError:
        raise AdapterError("IBM returned something that is not JSON. The site may have changed.") from None
    hits = data.get("hits") if isinstance(data, dict) else None
    if not isinstance(hits, dict) or not isinstance(hits.get("hits"), list):
        errors = data.get("errors") if isinstance(data, dict) else None
        raise AdapterError(f"IBM returned an unexpected response: {json.dumps(errors)[:200] if errors else 'no hits'}")
    return hits


def search(fetcher: Fetcher, keyword: str) -> list[ApiJob]:
    """All job postings matching a keyword, most relevant first."""
    found: dict[str, ApiJob] = {}
    for page in range(MAX_PAGES):
        hits = _get_page(fetcher, keyword.strip(), page)
        raw_jobs = hits["hits"]
        if not raw_jobs:
            break
        before = len(found)
        for raw in raw_jobs:
            job = _parse_job(raw)
            if job:
                found.setdefault(job.id, job)
        if len(found) == before:  # a page with nothing new: stop, never loop
            break
        total = hits.get("total")
        total = total.get("value") if isinstance(total, dict) else total
        if len(raw_jobs) < PAGE_SIZE or (isinstance(total, int) and (page + 1) * PAGE_SIZE >= total):
            break
    return list(found.values())
