"""Adapters for companies whose job list comes from a JSON API.

To add a company: write a module with a `search(fetcher, keyword)` function that
returns a list of ApiJob, and register it below under the name used in sources.txt.
"""

from __future__ import annotations

from typing import Callable

from ..fetcher import Fetcher
from . import amd, greenhouse, mediatek, realtek, tencent, workday
from .base import AdapterError, ApiJob, job_text

Adapter = Callable[[Fetcher, str], list[ApiJob]]

ADAPTERS: dict[str, Adapter] = {
    "amd": amd.search,
    "mediatek": mediatek.search,
    "realtek": realtek.search,
    "tencent": tencent.search,
    # Workday sites: "<key>": workday.make_search("<host>", "<tenant>", "<site>")
    "micron": workday.make_search("micron.wd1.myworkdayjobs.com", "micron", "External"),
    "intel": workday.make_search("intel.wd1.myworkdayjobs.com", "intel", "External"),
    "nxp": workday.make_search("nxp.myworkdayjobs.com", "nxp", "careers"),
    "broadcom": workday.make_search("broadcom.wd1.myworkdayjobs.com", "broadcom", "External_Career"),
    # Greenhouse-hosted job boards: "<key>": greenhouse.make_search("<board>")
    "tenstorrent": greenhouse.make_search("tenstorrent"),
    "asteralabs": greenhouse.make_search("asteralabs"),
}

__all__ = ["ADAPTERS", "Adapter", "AdapterError", "ApiJob", "job_text"]
