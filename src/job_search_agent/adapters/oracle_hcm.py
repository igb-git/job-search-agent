"""Companies whose careers site runs on Oracle Recruiting Cloud (Oracle HCM Fusion Cloud).

The careers page (e.g. https://careers.ti.com/en/sites/CX/jobs) is JavaScript-rendered,
but it reads a public REST API on an Oracle host that needs no session or token:

    GET https://<host>/hcmRestApi/resources/latest/recruitingCEJobRequisitions
        ?onlyData=true&expand=requisitionList.secondaryLocations
        &finder=findReqs;siteNumber=<site>,keyword="<kw>",limit=25,offset=<n>,sortBy=RELEVANCY
    GET https://<host>/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails
        ?expand=all&onlyData=true&finder=ById;Id="<id>",siteNumber=<site>

The search results have no description (TI's short description is empty), so each job
carries a fetch_description function; the pipeline calls it only for new jobs.

Register each company in adapters/__init__.py with make_search("<host>", "<site number>").
The host appears in the careers page HTML as <something>.fa.<region>.oraclecloud.com; the
site number is in the careers page address (/sites/<site number>/).
"""

from __future__ import annotations

import json
from typing import Callable
from urllib.parse import quote

from ..fetcher import Fetcher
from .base import AdapterError, ApiJob, html_to_text

PAGE_SIZE = 25
MAX_PAGES = 10  # safety limit: 250 jobs per keyword
HEADERS = {"Accept": "application/json"}
# Job text fields of the details response, in order. CorporateDescriptionStr ("Why TI?")
# and OrganizationDescriptionStr (legal notice) are the same for every job and left out.
TEXT_FIELDS = (
    ("", "ExternalDescriptionStr"),
    ("Responsibilities", "ExternalResponsibilitiesStr"),
    ("Qualifications", "ExternalQualificationsStr"),
)


def _text(value: object) -> str:
    return " ".join(value.split()) if isinstance(value, str) else ""


def _api(host: str) -> str:
    return f"https://{host}/hcmRestApi/resources/latest"


def _finder(name: str, **params: object) -> str:
    """Oracle's finder syntax: name;key=value,key=value. Text values are quoted."""
    parts = []
    for key, value in params.items():
        if isinstance(value, str) and key != "siteNumber" and key != "sortBy":
            value = '"' + value.replace('"', "") + '"'
        parts.append(f"{key}={value}")
    return quote(f"{name};{','.join(parts)}", safe=";=,")


def _load_json(fetcher: Fetcher, url: str, host: str) -> dict:
    result = fetcher.fetch(url, headers=HEADERS)
    try:
        data = json.loads(result.text)
    except ValueError:
        raise AdapterError(
            f"Oracle HCM ({host}) returned something that is not JSON. The site may have changed."
        ) from None
    items = data.get("items") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise AdapterError(f"Oracle HCM ({host}) returned an unexpected response shape.")
    return items[0] if items and isinstance(items[0], dict) else {}


# ---- search ------------------------------------------------------------------------


def _location(raw: dict) -> str | None:
    places = [_text(raw.get("PrimaryLocation"))]
    secondary = raw.get("secondaryLocations")
    if isinstance(secondary, list):
        places += [_text(loc.get("Name")) for loc in secondary if isinstance(loc, dict)]
    places = list(dict.fromkeys(place for place in places if place))  # unique, in order
    return "; ".join(places) or None


def _parse_job(raw: object, host: str, site: str) -> ApiJob | None:
    if not isinstance(raw, dict):
        return None
    job_id = str(raw.get("Id") or "").strip()
    title = _text(raw.get("Title"))
    if not job_id or not title:
        return None

    def fetch_description(fetcher: Fetcher) -> str | None:
        return _fetch_description(fetcher, host, site, job_id)

    return ApiJob(
        id=job_id,
        title=title,
        location=_location(raw),
        description=None,
        fetch_description=fetch_description,
    )


def search(fetcher: Fetcher, host: str, site: str, keyword: str) -> list[ApiJob]:
    """Jobs matching a keyword, most relevant first, without descriptions."""
    found: dict[str, ApiJob] = {}
    for page in range(MAX_PAGES):
        finder = _finder(
            "findReqs", siteNumber=site, keyword=keyword.strip(),
            limit=PAGE_SIZE, offset=page * PAGE_SIZE, sortBy="RELEVANCY",
        )
        url = (f"{_api(host)}/recruitingCEJobRequisitions?onlyData=true"
               f"&expand=requisitionList.secondaryLocations&finder={finder}")
        data = _load_json(fetcher, url, host)

        raw_jobs = data.get("requisitionList") or []
        if not isinstance(raw_jobs, list) or not raw_jobs:
            break
        before = len(found)
        for raw in raw_jobs:
            job = _parse_job(raw, host, site)
            if job:
                found.setdefault(job.id, job)
        if len(found) == before:  # a page with nothing new: stop, never loop
            break
        total = data.get("TotalJobsCount")
        if len(raw_jobs) < PAGE_SIZE or (isinstance(total, int) and len(found) >= total):
            break
    return list(found.values())


# ---- one job's description ---------------------------------------------------------


def _fetch_description(fetcher: Fetcher, host: str, site: str, job_id: str) -> str | None:
    finder = _finder("ById", Id=job_id, siteNumber=site)
    url = f"{_api(host)}/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder={finder}"
    info = _load_json(fetcher, url, host)
    if not info:
        raise AdapterError(f"Oracle HCM ({host}) returned no details for job {job_id}.")

    sections = []
    for label, key in TEXT_FIELDS:
        value = info.get(key)
        text = html_to_text(value) if isinstance(value, str) and value.strip() else ""
        if text:
            sections.append(f"{label}:\n{text}" if label else text)
    return "\n\n".join(sections) or None


# ---- registry ----------------------------------------------------------------------


def make_search(host: str, site: str) -> Callable[[Fetcher, str], list[ApiJob]]:
    """An adapter for one Oracle Recruiting Cloud site, for the ADAPTERS registry."""

    def search_site(fetcher: Fetcher, keyword: str) -> list[ApiJob]:
        return search(fetcher, host, site, keyword)

    search_site.__name__ = f"oracle_hcm_{site}"
    return search_site
