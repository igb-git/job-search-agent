"""Companies whose jobs are hosted on Greenhouse (job-boards.greenhouse.io/<board>).

Greenhouse's public Job Board API returns every open job of a board, with its full
description, in a single request, and has no keyword search. So each board is
downloaded once per run and filtered locally for each keyword.

One module serves every Greenhouse company: register each one in adapters/__init__.py
with make_search("<board>"). The board name is in the careers page HTML, as
job-boards.greenhouse.io/<board> (or boards.greenhouse.io/<board>).
"""

from __future__ import annotations

import html as html_lib
import json
import re
from typing import Callable

from bs4 import BeautifulSoup

from ..fetcher import Fetcher
from .base import AdapterError, ApiJob, html_to_text

ENDPOINT = "https://boards-api.greenhouse.io/v1/boards/{board}/jobs?content=true"
JSON_HEADERS = {"Accept": "application/json"}

# Greenhouse wraps each description in the company's shared intro and closing text.
# These are left out when matching keywords: Tenstorrent's intro mentions RISC-V, for
# example, which would make the keyword "RISC" match every job.
BOILERPLATE_CLASSES = ("content-intro", "content-conclusion", "content-pay-transparency")

# One download per board per run, shared by all keywords: board -> [(job, text to match)].
_cache: dict[str, list[tuple[ApiJob, str]]] = {}


def _text(value: object) -> str:
    return " ".join(value.split()) if isinstance(value, str) else ""


def _departments(raw: dict) -> list[str]:
    names = (_text(d.get("name")) for d in raw.get("departments") or [] if isinstance(d, dict))
    return [name for name in names if name]


def _search_text(title: str, departments: list[str], content: str) -> str:
    """Title, departments and the job-specific part of the description."""
    soup = BeautifulSoup(content, "lxml")
    for cls in BOILERPLATE_CLASSES:
        for tag in soup.find_all(class_=cls):
            tag.decompose()
    body = soup.get_text(" ")
    return " ".join([title, *departments, body])


def _parse_job(raw: object) -> tuple[ApiJob, str] | None:
    if not isinstance(raw, dict):
        return None

    job_id = str(raw.get("id") or "").strip()
    title = _text(raw.get("title"))
    if not job_id or not title:
        return None

    location_data = raw.get("location")
    location = _text(location_data.get("name")) if isinstance(location_data, dict) else ""

    departments = _departments(raw)
    content = raw.get("content")
    content = html_lib.unescape(content) if isinstance(content, str) else ""  # it arrives as &lt;div&gt;

    sections = []
    if departments:
        sections.append(f"Department: {', '.join(departments)}")
    body = html_to_text(content) if content.strip() else ""
    if body:
        sections.append(body)

    job = ApiJob(
        id=job_id,
        title=title,
        location=location or None,  # several places separated by ';', handled by the filter
        description="\n\n".join(sections) or None,
    )
    return job, _search_text(title, departments, content)


def _load_board(fetcher: Fetcher, board: str) -> list[tuple[ApiJob, str]]:
    result = fetcher.fetch(ENDPOINT.format(board=board), headers=JSON_HEADERS)
    try:
        data = json.loads(result.text)
    except ValueError:
        raise AdapterError(
            f"Greenhouse board '{board}' returned something that is not JSON. The board may have moved."
        ) from None
    if not isinstance(data, dict) or not isinstance(data.get("jobs"), list):
        raise AdapterError(f"Greenhouse board '{board}' returned an unexpected response shape.")

    found: dict[str, tuple[ApiJob, str]] = {}
    for raw in data["jobs"]:
        parsed = _parse_job(raw)
        if parsed:
            found.setdefault(parsed[0].id, parsed)
    return list(found.values())


def search(fetcher: Fetcher, board: str, keyword: str) -> list[ApiJob]:
    """Jobs on a board whose title, department or description mentions the keyword
    as a whole word (case-insensitive)."""
    if board not in _cache:
        _cache[board] = _load_board(fetcher, board)

    pattern = re.compile(rf"(?<!\w){re.escape(keyword.strip())}(?!\w)", re.IGNORECASE)
    return [job for job, text in _cache[board] if pattern.search(text)]


def make_search(board: str) -> Callable[[Fetcher, str], list[ApiJob]]:
    """An adapter for one Greenhouse board, for the ADAPTERS registry."""

    def search_board(fetcher: Fetcher, keyword: str) -> list[ApiJob]:
        return search(fetcher, board, keyword)

    search_board.__name__ = f"greenhouse_{board}"
    return search_board
