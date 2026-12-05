"""Companies whose careers site runs on Workday (<host>.myworkdayjobs.com).

Every Workday site has the same JSON API behind its JavaScript job search:

    POST https://<host>/wday/cxs/<tenant>/<site>/jobs            search, 20 jobs per page
    GET  https://<host>/wday/cxs/<tenant>/<site><externalPath>   one job, with its description

The search results have no description, so each job carries a fetch_description
function. The pipeline calls it only for jobs it has not stored yet, so a job's
details are downloaded once, not on every run.

One module serves every Workday company: register each one in adapters/__init__.py
with make_search("<host>", "<tenant>", "<site>"). All three are in the address of the
company's job search page: https://<host>/<site> (or /en-US/<site>); the tenant is
usually the first part of the host. The job's public page is https://<host>/<site>/<id>.
"""

from __future__ import annotations

import json
import re
from typing import Callable

from ..fetcher import Fetcher
from .base import AdapterError, ApiJob, html_to_text

PAGE_SIZE = 20  # Workday's maximum
MAX_PAGES = 10  # safety limit: 200 jobs per keyword
HEADERS = {
    "Accept": "application/json",
    "Content-Type": "application/json",
}
# "2 Locations": the search result does not say which, so the country filter must not use it.
SEVERAL_LOCATIONS = re.compile(r"^\d+\s+locations?$", re.IGNORECASE)


def _text(value: object) -> str:
    return " ".join(value.split()) if isinstance(value, str) else ""


def _api_base(host: str, tenant: str, site: str) -> str:
    return f"https://{host}/wday/cxs/{tenant}/{site}"


# ---- search ------------------------------------------------------------------------


def _get_page(fetcher: Fetcher, host: str, tenant: str, site: str, keyword: str, page: int) -> dict:
    body = {"appliedFacets": {}, "limit": PAGE_SIZE, "offset": page * PAGE_SIZE, "searchText": keyword}
    result = fetcher.fetch(
        f"{_api_base(host, tenant, site)}/jobs",
        headers={**HEADERS, "Referer": f"https://{host}/{site}"},
        method="POST",
        json_body=json.dumps(body, separators=(",", ":")),
    )
    try:
        data = json.loads(result.text)
    except ValueError:
        raise AdapterError(
            f"Workday ({host}/{site}) returned something that is not JSON. The site may have changed."
        ) from None
    if not isinstance(data, dict) or not isinstance(data.get("jobPostings", []), list):
        raise AdapterError(f"Workday ({host}/{site}) returned an unexpected response shape.")
    return data


def _parse_job(raw: object, host: str, tenant: str, site: str) -> ApiJob | None:
    if not isinstance(raw, dict):
        return None
    path = _text(raw.get("externalPath")).lstrip("/")  # "job/<place>/<title>_<req id>"
    title = _text(raw.get("title"))
    if not path or not title:
        return None

    location = _text(raw.get("locationsText")) or None
    if location and SEVERAL_LOCATIONS.match(location):
        location = None  # the full list comes with the description

    def fetch_description(fetcher: Fetcher) -> str | None:
        return _fetch_description(fetcher, host, tenant, site, path)

    return ApiJob(
        id=path,
        title=title,
        location=location,
        description=None,
        fetch_description=fetch_description,
    )


def search(fetcher: Fetcher, host: str, tenant: str, site: str, keyword: str) -> list[ApiJob]:
    """Jobs matching a keyword, as Workday's own search finds them, without descriptions."""
    found: dict[str, ApiJob] = {}
    total: int | None = None
    for page in range(MAX_PAGES):
        data = _get_page(fetcher, host, tenant, site, keyword, page)
        if page == 0:
            # Workday gives the real total only on the first page; later pages say 0.
            total = data.get("total") if isinstance(data.get("total"), int) else None

        postings = data.get("jobPostings") or []
        if not postings:
            break
        before = len(found)
        for raw in postings:
            job = _parse_job(raw, host, tenant, site)
            if job:
                found.setdefault(job.id, job)
        if len(found) == before:  # a page with nothing new: stop, never loop
            break
        if len(postings) < PAGE_SIZE or (total is not None and len(found) >= total):
            break
    return list(found.values())


# ---- one job's description ---------------------------------------------------------


def _fetch_description(fetcher: Fetcher, host: str, tenant: str, site: str, path: str) -> str | None:
    result = fetcher.fetch(f"{_api_base(host, tenant, site)}/{path}", headers={"Accept": "application/json"})
    try:
        info = json.loads(result.text).get("jobPostingInfo")
    except (ValueError, AttributeError):
        raise AdapterError(f"Workday ({host}) returned an unreadable job: {path}") from None
    if not isinstance(info, dict):
        raise AdapterError(f"Workday ({host}) returned a job without details: {path}")

    places = [_text(info.get("location"))]
    extra = info.get("additionalLocations")
    if isinstance(extra, list):
        places += [_text(place) for place in extra]
    places = [place for place in places if place]
    country = info.get("country")
    country = _text(country.get("descriptor")) if isinstance(country, dict) else ""

    lines = []
    if places:
        lines.append("Locations: " + "; ".join(places))
    if country:
        lines.append(f"Country: {country}")
    if _text(info.get("timeType")):
        lines.append(f"Time type: {_text(info.get('timeType'))}")

    description = info.get("jobDescription")
    body = html_to_text(description) if isinstance(description, str) and description.strip() else ""
    text = "\n".join(lines) + ("\n\n" + body if body else "")
    return text.strip() or None


# ---- registry ----------------------------------------------------------------------


def make_search(host: str, tenant: str, site: str) -> Callable[[Fetcher, str], list[ApiJob]]:
    """An adapter for one Workday site, for the ADAPTERS registry."""

    def search_site(fetcher: Fetcher, keyword: str) -> list[ApiJob]:
        return search(fetcher, host, tenant, site, keyword)

    search_site.__name__ = f"workday_{tenant}_{site}"
    return search_site
