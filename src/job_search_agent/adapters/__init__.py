"""Adapters for companies whose job list comes from a JSON API.

To add a company: register it in extra.py, under the name used in sources.txt.
Companies on Workday need one line; any other API needs a module with a
`search(fetcher, keyword)` function that returns a list of ApiJob.
"""

from __future__ import annotations

from typing import Callable

from ..fetcher import Fetcher
from . import workday
from .base import AdapterError, ApiJob, job_text
from .extra import EXTRA_ADAPTERS

Adapter = Callable[[Fetcher, str], list[ApiJob]]

ADAPTERS: dict[str, Adapter] = {
    # Workday sites: "<key>": workday.make_search("<host>", "<tenant>", "<site>")
    "adobe": workday.make_search("adobe.wd5.myworkdayjobs.com", "adobe", "external_experienced"),
    **EXTRA_ADAPTERS,
}

__all__ = ["ADAPTERS", "Adapter", "AdapterError", "ApiJob", "job_text"]
