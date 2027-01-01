-- Same table as src/job_search_agent/db.py, plus api_id (the company's own job ID,
-- used to download the description just before scoring) and a log of runs.
CREATE TABLE IF NOT EXISTS jobs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    url           TEXT NOT NULL UNIQUE,
    source_name   TEXT NOT NULL,
    keyword       TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'new'
                  CHECK (status IN ('new', 'scored', 'rejected', 'error')),
    title         TEXT,
    company       TEXT,
    location      TEXT,
    country       TEXT,
    tier          TEXT,
    sponsorship   TEXT,
    description   TEXT,
    score         REAL,
    reason        TEXT,
    reject_reason TEXT,
    attempts      INTEGER NOT NULL DEFAULT 0,
    last_error    TEXT,
    first_seen    TEXT NOT NULL,
    processed_at  TEXT,
    notified_at   TEXT,
    api_id        TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status);
CREATE INDEX IF NOT EXISTS idx_jobs_notify ON jobs (status, notified_at, score);

CREATE TABLE IF NOT EXISTS runs (
    id          TEXT PRIMARY KEY,
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    summary     TEXT,
    problems    TEXT
);
