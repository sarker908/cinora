#!/usr/bin/env python3
"""Add TMDB genres, posters and ratings to the TV show index at scan time.

Reads the CTG Fun TV show index produced by prepare_ctgfun.py and stores a small
`tmdb` object on every show it can identify, so the website can group shows by
genre without asking the metadata worker about each show for each visitor.

* Shows whose folder carries a [tmdb-ID] tag are looked up by that ID.
* Other shows are searched by cleaned title and year, and only an exact title
  match is accepted. Shows that cannot be identified simply get no `tmdb`.
* Results from the previous published index are reused for 30 days, so a normal
  run only looks up new shows.
* Credentials come from TMDB_API_READ_ACCESS_TOKEN (preferred) or TMDB_API_KEY.
  Without them the script does nothing and exits 0.
* TMDB failures never remove existing metadata and never block publishing.

Usage:
  python scripts/enrich_tv_tmdb.py --previous previous-tv-shows.json
  python scripts/enrich_tv_tmdb.py --self-test
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import json
import os
import re
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from json_sharding import encode_json, write_list_shards, write_mapping_shards

DEFAULT_API_BASE = "https://api.themoviedb.org/3"
MAX_INDEX_BYTES = 2 * 1024 * 1024 - 64 * 1024
TV_SEARCH_VERSION = 2
TV_GENRES = {
    10759: "Action & Adventure", 16: "Animation", 35: "Comedy", 80: "Crime",
    99: "Documentary", 18: "Drama", 10751: "Family", 10762: "Kids",
    9648: "Mystery", 10763: "News", 10764: "Reality", 10765: "Sci-Fi & Fantasy",
    10766: "Soap", 10767: "Talk", 10768: "War & Politics", 37: "Western",
}


class AuthError(RuntimeError):
    """TMDB rejected the credentials."""


class Aborted(RuntimeError):
    """Enrichment stopped early because TMDB looks unavailable."""


def norm(value) -> str:
    """Lowercase, accent-free, letters and digits only (any script)."""
    text = unicodedata.normalize("NFKD", str(value or "")).lower()
    # Keep letters, digits and non-accent marks (e.g. Bengali vowel signs); drop Latin accents and punctuation.
    return "".join(ch for ch in text if unicodedata.category(ch)[0] in "LNM" and not unicodedata.combining(ch))


_NOISE_TAIL = re.compile(
    r"[\s\-\u2013\u2014_.:,]*(?:"
    r"\((?:19|20)\d{2}\)|\[[^\]]*\]|"
    r"\b(?:dual|multi)[ -]?audio\b|\bhindi[ -]?dubbed\b|"
    r"\b(?:hindi|english|bangla|bengali|tamil|telugu|malayalam|kannada|urdu|korean|japanese|chinese|"
    r"dubbed|subbed|complete|season\s*\d+|s\d{1,2}|web[ -]?dl|webrip|bluray|dvdrip|brrip|hdrip|hdtv|sdtv|camrip|proper|repack|2160p|1080p|720p|480p|4k|10bit|hdr|aac|dts|x264|x265|hevc)\b"
    r")\s*$",
    re.IGNORECASE,
)


def clean_title(title) -> str:
    """Strip release noise (languages, quality tags, a trailing year) from a folder title."""
    original = re.sub(r"\s+", " ", str(title or "")).strip()
    text = original
    for _ in range(8):
        stripped = _NOISE_TAIL.sub("", text).strip()
        if not stripped or stripped == text:
            break
        text = stripped
    return text or original


def parse_year(value):
    match = re.search(r"\b(19|20)\d{2}\b", str(value or ""))
    return int(match.group(0)) if match else None


def compact_tv(raw: dict) -> dict:
    """Keep only what the website reads. Details and search results are both accepted."""
    genre_objects = [g for g in raw.get("genres") or [] if isinstance(g, dict) and isinstance(g.get("id"), int)]
    ids = [g["id"] for g in genre_objects] or [i for i in raw.get("genre_ids") or [] if isinstance(i, int)]
    names = [g["name"] for g in genre_objects if g.get("name")] or [TV_GENRES[i] for i in ids if i in TV_GENRES]
    out = {"id": int(raw["id"]), "name": str(raw.get("name") or raw.get("original_name") or "")}
    for key in ("first_air_date", "poster_path", "backdrop_path"):
        if raw.get(key):
            out[key] = str(raw[key])
    if raw.get("vote_average"):
        out["vote_average"] = round(float(raw["vote_average"]), 1)
    if raw.get("overview"):
        out["overview"] = str(raw["overview"]).strip()
    if raw.get("original_language"):
        out["original_language"] = str(raw["original_language"])
    cast = raw.get("credits", {}).get("cast", []) if isinstance(raw.get("credits"), dict) else []
    if cast:
        out["cast"] = [str(person.get("name", "")).strip() for person in cast[:8] if isinstance(person, dict) and person.get("name")]
    if ids:
        out["genre_ids"] = ids
    if names:
        out["genres"] = list(dict.fromkeys(names))
    return out


class TmdbClient:
    """Small rate-limited TMDB v3 client (read-only GETs) with retries."""

    def __init__(self, base=DEFAULT_API_BASE, token="", api_key="", rps=20.0, retries=4, fetch=None, sleep=time.sleep, clock=time.monotonic):
        self.base = base.rstrip("/")
        self.token = token
        self.api_key = api_key
        self.retries = retries
        self._fetch = fetch or self._urllib_fetch
        self._sleep = sleep
        self._clock = clock
        self._interval = 1.0 / max(rps, 0.1)
        self._next = 0.0
        self._lock = threading.Lock()
        self.requests = 0

    @staticmethod
    def _urllib_fetch(url, headers, timeout=20):
        request = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.status, response.read(), dict(response.headers)
        except urllib.error.HTTPError as error:
            return error.code, error.read(), dict(error.headers or {})

    def _throttle(self):
        with self._lock:
            now = self._clock()
            wait = self._next - now
            self._next = max(now, self._next) + self._interval
        if wait > 0:
            self._sleep(wait)

    def get(self, path, **params):
        """GET a TMDB path. Returns parsed JSON, or None for 404. Raises on auth/transport failure."""
        query = dict(params)
        headers = {"Accept": "application/json", "User-Agent": "cinemate-index-scanner"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        else:
            query["api_key"] = self.api_key
        url = self.base + path + "?" + urllib.parse.urlencode(query)
        last_error = "unknown error"
        for attempt in range(self.retries + 1):
            self._throttle()
            self.requests += 1
            try:
                status, body, response_headers = self._fetch(url, headers)
            except (OSError, TimeoutError) as error:
                last_error = type(error).__name__
                self._sleep(min(2 ** attempt, 8))
                continue
            if status == 200:
                return json.loads(body)
            if status == 404:
                return None
            if status in (401, 403):
                raise AuthError(f"TMDB rejected the credentials (HTTP {status})")
            if status == 429 or status >= 500:
                last_error = f"HTTP {status}"
                retry_after = {k.lower(): v for k, v in response_headers.items()}.get("retry-after")
                try:
                    delay = float(retry_after) if retry_after else 2 ** attempt
                except ValueError:
                    delay = 2 ** attempt
                self._sleep(min(delay, 15))
                continue
            raise RuntimeError(f"TMDB returned HTTP {status} for {path}")
        raise RuntimeError(f"TMDB request failed after retries for {path}: {last_error}")


def find_override(overrides: dict, show: dict):
    """Overrides map a show id, exact title or normalized title to a TMDB TV id."""
    for key in (str(show.get("id")), str(show.get("title")), norm(show.get("title"))):
        if key and key in overrides:
            return int(overrides[key])
    return None


def search_show(client: TmdbClient, show: dict):
    title = clean_title(show.get("title"))
    year = parse_year(show.get("year"))
    wanted = {norm(title), norm(show.get("title"))} - {""}
    if not wanted:
        return None

    def accepts(result):
        names = {norm(result.get("name")), norm(result.get("original_name"))} - {""}
        if not names & wanted:
            return False
        result_year = parse_year(result.get("first_air_date"))
        return not (year and result_year and abs(year - result_year) > 1)

    for use_year in ([True, False] if year else [False]):
        params = {"query": title, "include_adult": "false", "language": "en-US", "page": 1}
        if use_year:
            params["first_air_date_year"] = year
        data = client.get("/search/tv", **params) or {}
        matches = [item for item in data.get("results") or [] if isinstance(item, dict) and item.get("id") and accepts(item)]
        if matches:
            best = max(matches, key=lambda item: item.get("popularity") or 0)
            return compact_tv(best)
    return None


def lookup_show(client: TmdbClient, show: dict, override=None):
    """Return (compact tmdb or None, method). Raises on auth/transport errors."""
    candidates = []
    if override:
        candidates.append(("override", str(override)))
    if show.get("tmdbId"):
        candidates.append(("folder-id", str(show["tmdbId"])))
    for method, tmdb_id in candidates:
        raw = client.get(f"/tv/{urllib.parse.quote(tmdb_id)}", language="en-US", append_to_response="credits")
        if raw and raw.get("id"):
            return compact_tv(raw), method
    found = search_show(client, show)
    if found:
        detail = client.get(f"/tv/{urllib.parse.quote(str(found['id']))}", language="en-US", append_to_response="credits")
        return (compact_tv(detail) if detail else found), "search"
    return None, "none"


def is_fresh(entry: dict, today: dt.date, refresh_days: int, search_version: int = TV_SEARCH_VERSION) -> bool:
    tmdb = entry.get("tmdb")
    if isinstance(tmdb, dict) and not str(tmdb.get("overview") or "").strip():
        return False
    if int(entry.get("tmdbSearchVersion") or 0) != search_version or entry.get("tmdbLookupStatus") == "error":
        return False
    try:
        checked = dt.date.fromisoformat(str(entry.get("tmdbCheckedAt")))
    except (TypeError, ValueError):
        return False
    age = (today - checked).days
    return 0 <= age < refresh_days


def enrich(shows, previous, overrides, client, today, refresh_days=30, workers=6, max_lookups=6000, error_limit=25, log=print):
    """Fill show['tmdb'] in place. Returns a stats dict. Raises AuthError on bad credentials."""
    stats = {"reused": 0, "folder-id": 0, "override": 0, "search": 0, "none": 0, "errors": 0, "deferred": 0, "stale-kept": 0, "aborted": 0}
    pending = []
    for show in shows:
        source_directory = str(show.get("sourceDirectory") or "").replace("\\", "/")
        if re.match(r"(?i)^TV-Series/Pakistani-TV-Series(?:/|$)", source_directory):
            show["excludeFromGenres"] = True
            show.pop("tmdb", None)
            show["tmdbCheckedAt"] = today.isoformat()
            show["tmdbSearchVersion"] = TV_SEARCH_VERSION
            show["tmdbLookupStatus"] = "excluded"
            stats["excluded-pakistani"] = stats.get("excluded-pakistani", 0) + 1
            continue
        old = previous.get(str(show.get("id")))
        forced = find_override(overrides, show)
        old_tmdb = old.get("tmdb") if old else None
        if (old and is_fresh(old, today, refresh_days)
                and str(old.get("tmdbId") or "") == str(show.get("tmdbId") or "")
                and (forced is None or (old_tmdb and old_tmdb.get("id") == forced))):
            show["tmdb"] = old_tmdb
            show["tmdbCheckedAt"] = old["tmdbCheckedAt"]
            show["tmdbSearchVersion"] = TV_SEARCH_VERSION
            show["tmdbLookupStatus"] = old.get("tmdbLookupStatus") or ("matched" if old_tmdb else "miss")
            stats["reused"] += 1
            continue
        pending.append((show, forced, old))

    if len(pending) > max_lookups:
        for show, _, old in pending[max_lookups:]:
            if old and old.get("tmdb"):
                show["tmdb"], show["tmdbCheckedAt"] = old["tmdb"], old.get("tmdbCheckedAt", today.isoformat())
            stats["deferred"] += 1
        pending = pending[:max_lookups]

    mismatches = []
    abort = threading.Event()
    failure_lock = threading.Lock()
    failures = {"count": 0}

    def work(item):
        show, forced, _ = item
        if abort.is_set():
            raise Aborted()
        try:
            return lookup_show(client, show, forced)
        except AuthError:
            abort.set()
            raise
        except Exception:
            # Circuit breaker: when TMDB is down every lookup would retry with backoff,
            # so stop after a handful of failures and keep what the last index had.
            with failure_lock:
                failures["count"] += 1
                if failures["count"] >= error_limit:
                    abort.set()
            raise

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futures = [pool.submit(work, item) for item in pending]
        try:
            for item, future in zip(pending, futures):
                show, _, old = item
                try:
                    tmdb, method = future.result()
                except AuthError:
                    raise
                except Exception as error:  # transient TMDB/network problem: keep whatever we had
                    if isinstance(error, (Aborted, concurrent.futures.CancelledError)):
                        stats["aborted"] += 1
                    else:
                        stats["errors"] += 1
                        if stats["errors"] <= 10:
                            log(f"::warning::TMDB lookup failed for {show.get('title')!r}: {error}")
                    if old:
                        show["tmdb"] = old.get("tmdb")
                        show["tmdbCheckedAt"] = old.get("tmdbCheckedAt", today.isoformat())
                        if old.get("tmdb"):
                            stats["stale-kept"] += 1
                    else:
                        show["tmdb"] = None
                        show["tmdbCheckedAt"] = today.isoformat()
                    show["tmdbSearchVersion"] = TV_SEARCH_VERSION
                    show["tmdbLookupStatus"] = "error"
                    continue
                stats[method] += 1
                show["tmdb"] = tmdb
                show["tmdbCheckedAt"] = today.isoformat()
                show["tmdbSearchVersion"] = TV_SEARCH_VERSION
                show["tmdbLookupStatus"] = "matched" if tmdb else "miss"
                if tmdb and method == "folder-id" and norm(tmdb["name"]) not in {norm(show.get("title")), norm(clean_title(show.get("title")))}:
                    if len(mismatches) < 12:
                        mismatches.append((show.get("title"), tmdb["name"], tmdb["id"]))
        except AuthError:
            for future in futures:
                future.cancel()
            raise
    if abort.is_set() and stats["aborted"]:
        log(f"::warning::TMDB looked unavailable, so {stats['aborted']} shows were not looked up this run. "
            "Existing metadata was kept; the next scan will retry.")
    if mismatches:
        log("::notice::Folder TMDB IDs whose TMDB name differs from the folder title (fine for translations; "
            "otherwise add a fix to scripts/tmdb_tv_overrides.json): "
            + "; ".join(f"{a!r} -> {b!r} (tmdb {c})" for a, b, c in mismatches))
    return stats


def validate_index(shows):
    assert isinstance(shows, list) and shows, "TV index is empty"
    seen = set()
    for show in shows:
        sid = str(show.get("id"))
        assert sid and sid not in seen, f"Duplicate or missing show id: {sid}"
        seen.add(sid)
        tmdb = show.get("tmdb")
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(show.get("tmdbCheckedAt", ""))), f"Missing tmdbCheckedAt for {sid}"
        assert show.get("tmdbSearchVersion") == TV_SEARCH_VERSION, f"Bad TMDB search cache version for {sid}"
        assert show.get("tmdbLookupStatus") in {"matched", "miss", "error", "excluded"}, f"Bad TMDB lookup status for {sid}"
        if tmdb is None:
            continue
        assert isinstance(tmdb, dict) and isinstance(tmdb.get("id"), int) and tmdb["id"] > 0, f"Bad tmdb id for {sid}"
        assert isinstance(tmdb.get("name"), str), f"Bad tmdb name for {sid}"
        assert all(isinstance(i, int) for i in tmdb.get("genre_ids", [])), f"Bad genre_ids for {sid}"
        assert all(isinstance(n, str) and n for n in tmdb.get("genres", [])), f"Bad genres for {sid}"


def encode(value) -> bytes:
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return default


def write_overview_chunks(shows, output_dir: Path):
    """Persist TMDB synopses in content-addressed shards bounded by encoded bytes."""
    overviews = {}
    for show in shows:
        tmdb = show.get("tmdb")
        if not isinstance(tmdb, dict) or not tmdb.get("id"):
            continue
        overview = str(tmdb.get("overview") or "").strip()
        if overview:
            key = str(int(tmdb["id"]))
            if key not in overviews or len(overview) > len(overviews[key]):
                overviews[key] = overview
    names = write_mapping_shards(dict(sorted(overviews.items(), key=lambda pair: int(pair[0]))),
                                 output_dir, "ctgfun-tv-overviews")
    for show in shows:
        tmdb = show.get("tmdb")
        if isinstance(tmdb, dict):
            tmdb.pop("overview", None)
    return names, len(overviews), sum((output_dir / name).stat().st_size for name in names)


def self_test() -> int:
    """Offline checks with a fake TMDB. No network, no credentials."""
    assert norm("Wolfsbane: Ünïcode!") == "wolfsbaneunicode" and norm("বাংলা 2") == "বাংলা2"
    assert clean_title("When Life Gives You Tangerines Dual audio") == "When Life Gives You Tangerines"
    assert clean_title("Panchayat (2020) 1080p WEB-DL") == "Panchayat"
    assert clean_title("Dark") == "Dark" and clean_title("1899") == "1899" and clean_title("S1") == "S1"
    assert clean_title("The English Patient") == "The English Patient"
    assert clean_title("Panchayat Hindi 1080p WEB-DL") == "Panchayat"
    assert clean_title("Some Show Hindi Dubbed HDRip 720p DVDRip") == "Some Show"
    assert parse_year("2018") == 2018 and parse_year("2018-2020") == 2018 and parse_year("") is None
    full = compact_tv({"id": 5, "name": "X", "genres": [{"id": 18, "name": "Drama"}, {"id": 37, "name": "Western"}],
                       "poster_path": "/p.jpg", "vote_average": 7.456, "first_air_date": "2020-01-01", "overview": "dropped"})
    assert full == {"id": 5, "name": "X", "first_air_date": "2020-01-01", "poster_path": "/p.jpg", "vote_average": 7.5,
                    "genre_ids": [18, 37], "genres": ["Drama", "Western"], "overview": "dropped"}, full
    assert compact_tv({"id": 6, "name": "Y", "genre_ids": [37, 18, 99999]})["genres"] == ["Western", "Drama"]

    calls = []
    routes = {
        "/tv/100": {"id": 100, "name": "Folder Show", "genres": [{"id": 35, "name": "Comedy"}], "first_air_date": "2019-05-01", "overview": "A synopsis."},
        "/tv/300": {"id": 300, "name": "Override Show", "genres": [{"id": 80, "name": "Crime"}], "overview": "A synopsis."},
    }
    searches = {
        "Noisy Show": {"results": [
            {"id": 11, "name": "Noisy Show", "first_air_date": "2010-01-01", "genre_ids": [18], "popularity": 99},
            {"id": 12, "name": "Noisy Show", "first_air_date": "2021-02-01", "genre_ids": [16], "popularity": 5},
            {"id": 13, "name": "Noisy Show", "first_air_date": "2021-09-01", "genre_ids": [10765], "popularity": 50, "overview": "A synopsis."}]},
        "Unknown Thing": {"results": [{"id": 21, "name": "Something Else", "first_air_date": "2021-01-01", "genre_ids": [18]}]},
    }
    state = {"fail_429": 1}

    def fake_fetch(url, headers):
        parsed = urllib.parse.urlparse(url)
        query = urllib.parse.parse_qs(parsed.query)
        calls.append(parsed.path)
        assert headers.get("Authorization") == "Bearer secret" and "api_key" not in query
        if parsed.path == "/3/tv/429" and state["fail_429"]:
            state["fail_429"] -= 1
            return 429, b"{}", {"Retry-After": "0"}
        if parsed.path == "/3/tv/401":
            return 401, b"{}", {}
        if parsed.path.startswith("/3/tv/"):
            body = routes.get(parsed.path[2:])
            return (200, json.dumps(body).encode(), {}) if body else (404, b"{}", {})
        if parsed.path == "/3/search/tv":
            return 200, json.dumps(searches.get(query["query"][0], {"results": []})).encode(), {}
        return 500, b"{}", {}

    def make_client(**kwargs):
        return TmdbClient(base="https://tmdb.test/3", token="secret", rps=1000, fetch=fake_fetch, sleep=lambda _s: None, **kwargs)

    today = dt.date(2026, 12, 13)
    shows = [
        {"id": "a", "title": "Folder Show", "year": 2019, "tmdbId": "100"},
        {"id": "b", "title": "Noisy Show Dual audio", "year": 2021},
        {"id": "c", "title": "Unknown Thing", "year": 2021},
        {"id": "d", "title": "Wrong Id Show", "year": 2020, "tmdbId": "999"},
        {"id": "e", "title": "Mystery Title", "year": 2020},
        {"id": "f", "title": "Retry Me", "year": 2020, "tmdbId": "429"},
    ]
    routes["/tv/429"] = {"id": 429, "name": "Retry Me", "genres": [{"id": 18, "name": "Drama"}], "overview": "A synopsis."}
    overrides = {"e": 300}
    stats = enrich(shows, {}, overrides, make_client(), today, log=lambda *_: None)
    by_id = {s["id"]: s for s in shows}
    assert by_id["a"]["tmdb"]["genres"] == ["Comedy"], by_id["a"]
    assert by_id["b"]["tmdb"]["id"] == 13, "should skip the 2010 candidate and pick the more popular 2021 one"
    assert by_id["c"].get("tmdb") is None and by_id["c"].get("tmdbCheckedAt") == "2026-12-13", "misses must be cached"
    assert by_id["d"].get("tmdb") is None and by_id["d"].get("tmdbLookupStatus") == "miss", "404 id with no title match stays unmatched and cached"
    assert by_id["e"]["tmdb"]["id"] == 300, "override wins"
    assert by_id["f"]["tmdb"]["id"] == 429, "429 is retried"
    assert stats["folder-id"] == 2 and stats["search"] == 1 and stats["override"] == 1 and stats["none"] == 2, stats
    assert all(s.get("tmdbCheckedAt") == "2026-12-13" for s in shows if "tmdb" in s)
    validate_index(shows)
    excluded = [{"id": "pak", "title": "Pakistani Example", "sourceDirectory": "TV-Series/Pakistani-TV-Series/Example"}]
    excluded_stats = enrich(excluded, {}, {}, make_client(), today, log=lambda *_: None)
    assert excluded_stats["excluded-pakistani"] == 1 and excluded[0]["tmdbLookupStatus"] == "excluded"
    validate_index(excluded)

    before = len(calls)
    again = [{k: v for k, v in s.items() if k not in ("tmdb", "tmdbCheckedAt")} for s in shows]
    previous = {s["id"]: s for s in shows}
    stats2 = enrich(again, previous, overrides, make_client(), today + dt.timedelta(days=3), log=lambda *_: None)
    new_calls = len(calls) - before
    assert stats2["reused"] == 6 and new_calls == 0, (stats2, new_calls)  # matched and unmatched results are cached
    stats3 = enrich([dict(s) for s in again], previous, overrides, make_client(), today + dt.timedelta(days=45), log=lambda *_: None)
    assert stats3["reused"] == 0, "entries older than the refresh window are looked up again"
    cached_miss = {"z": {"id": "z", "tmdbId": "", "tmdb": None, "tmdbCheckedAt": "2026-12-13", "tmdbSearchVersion": TV_SEARCH_VERSION, "tmdbLookupStatus": "miss"}}
    forced_show = [{"id": "z", "title": "Mystery Title", "year": 2020}]
    forced_stats = enrich(forced_show, cached_miss, {"z": 300}, make_client(), today + dt.timedelta(days=3), log=lambda *_: None)
    assert forced_show[0]["tmdb"]["id"] == 300 and forced_stats["override"] == 1, "a new override must bypass a cached miss"

    try:
        enrich([{"id": "z", "title": "Bad Auth", "tmdbId": "401"}], {}, {}, make_client(), today, log=lambda *_: None)
        raise SystemExit("expected AuthError")
    except AuthError:
        pass

    def broken_fetch(url, headers):
        raise OSError("network down")
    broken = TmdbClient(base="https://tmdb.test/3", token="secret", rps=1000, retries=1, fetch=broken_fetch, sleep=lambda _s: None)
    kept = [{"id": "a", "title": "Folder Show", "year": 2019, "tmdbId": "100"}]
    old = {"a": {"id": "a", "tmdbId": "100", "tmdb": {"id": 100, "name": "Folder Show", "genres": ["Comedy"]}, "tmdbCheckedAt": "2026-01-01"}}
    stats4 = enrich(kept, old, {}, broken, today, log=lambda *_: None)
    assert stats4["errors"] == 1 and kept[0]["tmdb"]["id"] == 100, "network failure keeps the previous metadata"
    attempts = {"n": 0}

    def down_fetch(url, headers):
        attempts["n"] += 1
        raise OSError("network down")
    down = TmdbClient(base="https://tmdb.test/3", token="secret", rps=1000, retries=0, fetch=down_fetch, sleep=lambda _s: None)
    many = [{"id": f"s{i}", "title": f"Show {i}", "year": 2020, "tmdbId": str(500 + i)} for i in range(400)]
    stats5 = enrich(many, {}, {}, down, today, workers=1, error_limit=5, log=lambda *_: None)
    assert attempts["n"] <= 10 and stats5["aborted"] >= 390 and stats5["errors"] <= 10, (attempts, stats5)

    # Ten-times-current-catalogue regression plus one record larger than a shard target.
    large = [{
        "id": f"large-{i}", "title": f"Large Catalogue Show {i}",
        "tmdbCheckedAt": today.isoformat(), "tmdbSearchVersion": TV_SEARCH_VERSION,
        "tmdbLookupStatus": "matched",
        "tmdb": {"id": 100000 + i, "name": f"Large Catalogue Show {i}",
                 "overview": ("A long but real-looking synopsis for this synthetic test. " * 18).strip(),
                 "genre_ids": [18], "genres": ["Drama"], "poster_path": "/poster.jpg",
                 "vote_average": 7.5, "first_air_date": "2020-01-01"}
    } for i in range(4000)]
    validate_index(large)
    full_size = len(encode(large))
    assert full_size > MAX_INDEX_BYTES, f"Large-catalogue fixture should exceed the legacy index cap: {full_size}"
    with __import__("tempfile").TemporaryDirectory() as tmp:
        chunk_names, overview_count, overview_bytes = write_overview_chunks(large, Path(tmp))
        restored = {}
        for name in chunk_names:
            path = Path(tmp) / name
            assert path.stat().st_size <= 1_500_000
            restored.update(read_json(path, {}))
        assert overview_count == 4000 and len(restored) == 4000 and len(restored["100000"]) > 500
        assert all("overview" not in row["tmdb"] for row in large)

        ten_x = [{"id": f"10x-{i}", "title": f"Synthetic Series {i}", "tmdb": {"id": i + 1}}
                 for i in range(40000)]
        ten_x_names = write_list_shards(ten_x, Path(tmp), "ten-x-tv")
        ten_x_rows = []
        for name in ten_x_names:
            path = Path(tmp) / name
            assert path.stat().st_size <= 1_500_000, f"Regular TV shard exceeded byte target: {name}"
            ten_x_rows.extend(read_json(path, []))
        assert len(ten_x_rows) == 40000 and len(ten_x_names) > 1

        oversized = [{"id": "oversized", "title": "Large record", "payload": "x" * 1_600_000}]
        oversized_names = write_list_shards(oversized, Path(tmp), "oversized-tv")
        assert len(oversized_names) == 1
        assert read_json(Path(tmp) / oversized_names[0], [])[0]["id"] == "oversized"
    print(f"Enrichment self-tests passed (base: {full_size:,} bytes; 10x catalogue: 40,000 records / {len(ten_x_names)} shards; overview shards: {len(chunk_names)}; overview bytes: {overview_bytes:,})")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tv-shows", type=Path, default=Path("data/ctgfun/ctgfun-tvshows.json"))
    parser.add_argument("--previous", type=Path, help="previously published TV index, reused as a cache")
    parser.add_argument("--overrides", type=Path, default=Path("scripts/tmdb_tv_overrides.json"))
    parser.add_argument("--refresh-days", type=int, default=30)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--rps", type=float, default=20.0)
    parser.add_argument("--max-lookups", type=int, default=6000)
    parser.add_argument("--retries", type=int, default=3)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()

    token = os.environ.get("TMDB_API_READ_ACCESS_TOKEN", "").strip()
    api_key = os.environ.get("TMDB_API_KEY", "").strip()
    if not token and not api_key:
        print("::notice::TMDB credentials are not configured (secret TMDB_API_READ_ACCESS_TOKEN); "
              "skipping TV genre enrichment. The site falls back to on-demand lookups.")
        return 0

    shows = read_json(args.tv_shows, None)
    if not isinstance(shows, list) or not shows:
        print(f"::error::{args.tv_shows} is missing or empty", file=sys.stderr)
        return 1
    previous_rows = read_json(args.previous, []) if args.previous else []
    previous = {str(row.get("id")): row for row in previous_rows if isinstance(row, dict)}
    overrides = read_json(args.overrides, {})
    overrides = {str(k): v for k, v in overrides.items() if not str(k).startswith("_")} if isinstance(overrides, dict) else {}

    client = TmdbClient(base=os.environ.get("TMDB_API_BASE", DEFAULT_API_BASE), token=token, api_key=api_key, rps=args.rps, retries=args.retries)
    started = time.monotonic()
    try:
        stats = enrich(shows, previous, overrides, client, dt.datetime.now(dt.timezone.utc).date(),
                       refresh_days=args.refresh_days, workers=args.workers, max_lookups=args.max_lookups)
    except AuthError as error:
        print(f"::error::{error}. Check the TMDB_API_READ_ACCESS_TOKEN secret. Publishing continues without new genres.")
        return 1

    matched = sum(1 for show in shows if show.get("tmdb"))
    try:
        validate_index(shows)
        overview_chunks, overview_count, overview_bytes = write_overview_chunks(shows, args.tv_shows.parent)
        manifest_path = args.tv_shows.parent / "ctgfun-manifest.json"
        manifest = read_json(manifest_path, None)
        if not isinstance(manifest, dict):
            raise ValueError(f"Missing or invalid CTG manifest: {manifest_path}")
        manifest["tvOverviewChunks"] = overview_chunks
        manifest["tvOverviewCount"] = overview_count
        tv_chunks = write_list_shards(shows, args.tv_shows.parent, "ctgfun-tvshows")
        if not tv_chunks:
            raise ValueError("TV sharding produced no index files.")
        manifest["tvShowChunks"] = tv_chunks
        manifest["tvShows"] = tv_chunks[0]
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        payload_bytes = sum((args.tv_shows.parent / name).stat().st_size for name in tv_chunks)
    except (AssertionError, ValueError) as error:
        print(f"::error::Enriched TV index failed validation, leaving it unchanged: {error}")
        return 1
    unmatched = len(shows) - matched
    print(json.dumps({"shows": len(shows), "withTmdb": matched, "withoutTmdb": unmatched, **stats,
                      "requests": client.requests, "seconds": round(time.monotonic() - started, 1),
                      "indexBytes": payload_bytes, "tvIndexChunks": len(tv_chunks), "overviewCount": overview_count,
                      "overviewChunks": len(overview_chunks), "overviewBytes": overview_bytes}))
    if unmatched:
        print(f"::notice::{unmatched} shows have no TMDB match and appear under 'Other Shows' on the site.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
