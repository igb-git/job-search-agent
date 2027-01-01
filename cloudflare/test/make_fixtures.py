"""Records live pages and what the Python version makes of them, for parity.test.js.

Run from the project root: PYTHONPATH=src .venv/bin/python cloudflare/test/make_fixtures.py
Downloads a few pages from every source, one process per source. Reads data/jobs.db
without changing it. The output (test/fixtures/) is not committed.
"""
import json
import re
import sqlite3
import sys
from concurrent.futures import ProcessPoolExecutor, as_completed
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

from job_search_agent import adapters, fetcher, matcher
from job_search_agent.config import load_config
from job_search_agent.db import canonical_url
from job_search_agent.fetcher import Fetcher
from job_search_agent.filters import KNOWN_COUNTRIES, JobFilter, location_from_page_text
from job_search_agent.links import extract_links, filter_by_pattern
from job_search_agent.notify.telegram import build_matches_messages
from job_search_agent.pagetext import extract_page_text
from job_search_agent.sources import fill_template, load_sources

OUT = Path(__file__).with_name("fixtures")
KEYWORD = "manager"


class Recorder:
    """A Fetcher that remembers each response."""

    def __init__(self, fetcher):
        self.fetcher, self.responses = fetcher, []

    def fetch(self, url, **kwargs):
        result = self.fetcher.fetch(url, **kwargs)
        self.responses.append({"text": result.text, "finalUrl": result.final_url})
        return result


def job_dict(job, company):
    return {"id": job.id, "title": job.title, "location": job.location,
            "text": adapters.job_text(job, company)}


def record(source):
    for module in vars(adapters).values():
        if hasattr(module, "MAX_PAGES"):
            module.MAX_PAGES = 2
    fetcher.MAX_ATTEMPTS = 1  # do not wait long for a site that is down
    recorder = Recorder(Fetcher(3, 15))
    data = {"name": source.name, "adapter": source.adapter, "keyword": KEYWORD}
    try:
        if source.adapter:
            jobs = adapters.ADAPTERS[source.adapter](recorder, KEYWORD)
            data["pages"] = list(recorder.responses)
            data["jobs"] = [job_dict(job, source.name) for job in jobs]
            data["details"] = []
            for job in [j for j in jobs if j.fetch_description][:3]:
                recorder.responses.clear()
                full = replace(job, description=job.fetch_description(recorder))
                data["details"].append({**job_dict(full, source.name), "response": recorder.responses[0]["text"]})
        else:
            page = recorder.fetch(fill_template(source.url_template, KEYWORD))
            links = extract_links(page.text, page.final_url)
            found = filter_by_pattern(links, source.link_pattern)
            data["pages"] = list(recorder.responses)
            data["links"] = [{"url": link.url, "text": link.text} for link in links]
            data["jobs"] = [{"url": link.url, "text": link.text} for link in found]
            data["postings"] = []
            for link in found[:3]:
                html = recorder.fetch(link.url).text
                posting = extract_page_text(html)
                data["postings"].append({"html": html, "title": posting.title, "text": posting.text})
    except Exception as exc:
        data["error"] = f"{type(exc).__name__}: {exc}"
    (OUT / f"source-{re.sub('[^a-z0-9]+', '-', source.name.lower())}.json").write_text(json.dumps(data))
    return f"{source.name}: {data.get('error') or str(len(data['jobs'])) + ' jobs'}"


def offline():
    """Pure functions, run on the stored jobs and on awkward examples."""
    db = sqlite3.connect("file:data/jobs.db?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    rows = db.execute("SELECT * FROM jobs ORDER BY id").fetchall()
    urls = [row["url"] for row in rows] + [
        "HTTPS://Example.com/Jobs/12/?utm_source=x&b=2&a=1#top", "https://e.com?q=a+b%20c&x=&gclid=1",
        "https://e.com/a%20b/é?name=é(1)~*'!", "https://e.com/x?flag&b=%zz", "https://e.com/?id=1&id=0"]
    places = sorted({row[key] for row in rows for key in ("title", "location", "country") if row[key]}) + [
        "Austin, TX", "Chennai, TN", "Dublin; Austin, TX", "Haifa | Tel Aviv", "Boston, MA 02110", "AUSTRIA", "us", "US"]
    texts = [row["description"] for row in rows if row["description"]][:400]
    countries = [group.label for group in KNOWN_COUNTRIES]
    job_filter = JobFilter(countries, ["security clearance", "C++"])
    verdict = lambda v: {"blocked": v.blocked, "reason": v.reason}
    jobs = [dict(row) for row in rows if row["score"] is not None][:25]
    jobs.append({**jobs[0], "title": "R&D <Lead> \"x\" 'y'", "score": 7.5, "tier": None, "company": None})
    return {
        "canonical": [[url, canonical_url(url)] for url in urls],
        "countries": countries,
        "locations": [[place, verdict(job_filter.check_location(place))] for place in places],
        "postings": [[text, location_from_page_text(text), verdict(job_filter.check_posting(text))] for text in texts],
        "messages": {"jobs": jobs, "expected": build_matches_messages([SimpleNamespace(**job) for job in jobs])},
        "prompt": {"text": texts[0], "expected": matcher.build_prompt(
            matcher.load_prompt_template(), "I am $& {x}", ["Japan", "France"], texts[0])},
    }


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    cfg = load_config("config.yaml")
    (OUT / "offline.json").write_text(json.dumps(offline()))
    sources = load_sources(cfg.sources_file)
    with ProcessPoolExecutor(len(sources)) as pool:
        for done in as_completed([pool.submit(record, source) for source in sources]):
            print(done.result(), file=sys.stderr, flush=True)
