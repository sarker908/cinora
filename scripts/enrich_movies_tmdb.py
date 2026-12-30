#!/usr/bin/env python3
"""Add TMDB genres, posters and ratings to the movie catalogue at scan time.

Runs after the scanner and before the catalogue is split into chunks. It reads
a CTG Fun JSON index and stores a small `tmdb` object on every movie row it can identify,
so the website can build movie genre shelves without asking the metadata worker about
each of the ~15,000 movies on every visit.

* Movies are grouped exactly like the website groups them (title + year).
* A [tmdb-ID] tag in the folder path is looked up by ID; every other movie is searched
  by cleaned title and year, and only an exact title match with a release year within
  one year is accepted. Movies that cannot be identified simply get no `tmdb`.
* The previously published movie chunks act as a cache, so a normal run only looks up
  new movies. A run that hits its time limit keeps what it found and continues next run.
* Credentials come from TMDB_API_READ_ACCESS_TOKEN (preferred) or TMDB_API_KEY. Without
  them the script does nothing and exits 0.
* TMDB failures never remove existing metadata and never block publishing.

Usage:
  python scripts/enrich_movies_tmdb.py --previous previous-movies/
  python scripts/enrich_movies_tmdb.py --self-test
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
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from enrich_tv_tmdb import AuthError, Aborted, TmdbClient, norm, parse_year  # noqa: E402  (shared helpers)

DEFAULT_API_BASE = "https://api.themoviedb.org/3"
FOLDER_ID = re.compile(r"\[tmdb(?:id)?-(\d+)\]", re.IGNORECASE)


def group_key(title, year) -> str:
    """Same grouping key the website uses (letters and digits only, plus year)."""
    text = unicodedata.normalize("NFKD", str(title or "")).lower()
    chars = []
    for ch in text:
        if 0x0300 <= ord(ch) <= 0x036F and chars and "LATIN" in unicodedata.name(chars[-1], ""):
            continue
        chars.append(ch)
    return "".join(ch for ch in chars if unicodedata.category(ch)[0] in "LMN") + "|" + str(year or "")


MOVIE_SEARCH_CLEANUP_VERSION = 5

_MOVIE_LANGUAGE_TAGS = (
    "hindi|punjabi|arabic|english|bangla|bengali|tamil|telugu|malayalam|kannada|urdu|"
    "korean|japanese|chinese|gujarati|marathi|bhojpuri|nepali|sinhala|french|spanish|"
    "german|russian|thai|indonesian|turkish|persian|pashto|portuguese|danish|swedish|"
    "norwegian|polish|italian|dutch|vietnamese|hebrew|greek|cantonese|mandarin|"
    "ukrainian|romanian|hungarian|czech|finnish|swahili|icelandic"
)
_MOVIE_LANGUAGE_TAIL = re.compile(
    rf"(?:^|[\s._-])(?:{_MOVIE_LANGUAGE_TAGS})\s*$", re.IGNORECASE
)
_MOVIE_RELEASE_TAIL = re.compile(
    r"(?:^|[\s._-])(?:"
    r"dual[ ._-]?audio|multi[ ._-]?audio|hindi[ ._-]?dubbed|"
    r"web[ ._-]?dl|web[ ._-]?rip|we[ ._-]?rip|web[ ._-]?hd|sdtv(?:[ ._-]?rip)?|blu[ ._-]?ray|brrip|"
    r"hdrip|dvdrip|dvd[ ._-]?rip|dvdscr|dvdscreener|bdrip|hdcam|hdts|hdtc|camrip|hdtv|pre[ ._-]?dvd|predvd|"
    r"2160p|1440p|1080p|720p|576p|480p|360p|4k|8k|uhd|fhd|"
    r"x264|x265|h264|h265|hevc|av1|xvid|divx|1cd(?:rip)?|2cd(?:rip)?|"
    r"esubs?|ensubbed|engsubs?|subbed|dubbed|"
    r"aac|ac3|eac3|ddp(?:5[ ._-]?1)?|dts(?:hd)?|atmos|"
    r"proper|repack|remux"
    r")\s*$",
    re.IGNORECASE,
)

_MOVIE_CONTEXT_RELEASE_TAIL = re.compile(
    r"(?:^|[\s._-])(?:hq|true|org|original|unrated|extended|uncut|nf|rip)\s*$",
    re.IGNORECASE,
)

_MOVIE_RELEASE_CONTEXT = re.compile(
    r"\b(?:2160p|1440p|1080p|720p|576p|480p|360p|4k|8k|uhd|fhd|"
    r"web[ ._-]?(?:dl|rip|hd)|we[ ._-]?rip|sdtv(?:[ ._-]?rip)?|blu[ ._-]?ray|brrip|hdrip|dvdrip|hdcam|hdts|"
    r"pre[ ._-]?dvd|predvd|dvdrip|dvd[ ._-]?rip|dvdscr|dvdscreener|bdrip|hdtc|camrip|x264|x265|h264|h265|hevc|av1|xvid|divx|"
    r"dual[ ._-]?audio|multi[ ._-]?audio|esubs?|ensubbed|engsubs?|"
    r"aac|ac3|eac3|ddp|dts|atmos)\b",
    re.IGNORECASE,
)


def clean_movie_search_title(group: dict) -> str:
    """Remove clear trailing release tags from the TMDB query, never from catalogue titles."""
    original = re.sub(r"\s+", " ", str(group.get("title") or "")).strip()
    text = re.sub(r"\s*(?:\((?:19|20)\d{2}\)|\[(?:19|20)\d{2}\])\s*$", "", original).strip()
    rows = group.get("rows") or []
    first_row = rows[0] if rows and isinstance(rows[0], dict) else {}
    release_context = bool(_MOVIE_RELEASE_CONTEXT.search(" ".join(
        str(first_row.get(key) or "") for key in ("fileName", "sourceDirectory", "directUrl")
    )))

    for _ in range(16):
        release_match = _MOVIE_RELEASE_TAIL.search(text)
        if not release_match and release_context:
            release_match = _MOVIE_CONTEXT_RELEASE_TAIL.search(text)
        if release_match:
            text = text[:release_match.start()].rstrip(" ._-")
            continue

        # A single trailing language is ambiguous without release context.
        # Consecutive language labels (e.g. "Hindi Arabic") are release tags.
        probe = text
        language_count = 0
        while True:
            language_match = _MOVIE_LANGUAGE_TAIL.search(probe)
            if not language_match:
                break
            language_count += 1
            probe = probe[:language_match.start()].rstrip(" ._-")
        if language_count >= 2 or (language_count == 1 and release_context):
            text = probe
            continue
        break
    return text or original


def compact_movie(raw: dict) -> dict:
    """Keep only what the movie shelves and cards read (genre names come from ids)."""
    genre_objects = [g for g in raw.get("genres") or [] if isinstance(g, dict) and isinstance(g.get("id"), int)]
    ids = [g["id"] for g in genre_objects] or [i for i in raw.get("genre_ids") or [] if isinstance(i, int)]
    out = {"id": int(raw["id"]), "title": str(raw.get("title") or raw.get("original_title") or "")}
    for key in ("release_date", "poster_path", "backdrop_path"):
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
    return out


def build_groups(movies):
    """Group rows like the website does. Returns {key: {rows, title, year, tmdbId, ids}}."""
    groups = {}
    for row in movies:
        key = group_key(row.get("title"), row.get("year"))
        if key.startswith("|"):  # title has no Latin letters/digits: never merge unrelated movies
            key = "title:" + str(row.get("title")) + key
        group = groups.setdefault(key, {"rows": [], "title": row.get("title"), "year": row.get("year"), "tmdbId": "", "ids": set()})
        group["rows"].append(row)
        group["ids"].add(str(row.get("id")))
        if not group["tmdbId"]:
            match = FOLDER_ID.search(urllib.parse.unquote(str(row.get("sourceDirectory") or row.get("directUrl") or "")))
            if match:
                group["tmdbId"] = match.group(1)
    return groups


def find_override(overrides: dict, key: str, group: dict):
    """Overrides map a group key, a row id, 'Title (Year)' or the title to a TMDB movie id."""
    candidates = [key, *sorted(group["ids"]), f"{group['title']} ({group['year']})", str(group["title"])]
    for candidate in candidates:
        if candidate in overrides:
            return int(overrides[candidate])
    return None


def search_movie(client: TmdbClient, group: dict):
    title = clean_movie_search_title(group)
    year = parse_year(group.get("year"))
    wanted = {group_key(title, ""), group_key(group.get("title"), "")} - {"|"}
    if not wanted:
        return None

    def accepts(result):
        names = {group_key(result.get("title"), ""), group_key(result.get("original_title"), "")} - {"|"}
        if not names & wanted:
            return False
        result_year = parse_year(result.get("release_date"))
        return not (year and result_year and abs(year - result_year) > 1)

    for use_year in ([True, False] if year else [False]):
        params = {"query": title, "include_adult": "false", "language": "en-US", "page": 1}
        if use_year:
            params["year"] = year
        data = client.get("/search/movie", **params) or {}
        matches = [item for item in data.get("results") or [] if isinstance(item, dict) and item.get("id") and accepts(item)]
        if matches:
            return compact_movie(max(matches, key=lambda item: item.get("popularity") or 0))
    return None


def has_genre_metadata(tmdb: dict | None) -> bool:
    """True only when cached TMDB metadata can actually populate a genre shelf."""
    if not isinstance(tmdb, dict):
        return False
    values = tmdb.get("genre_ids") or [
        item.get("id") for item in tmdb.get("genres", [])
        if isinstance(item, dict)
    ]
    return any(isinstance(value, int) and value in {
        28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402,
        9648, 10749, 878, 10770, 53, 10752, 37
    } for value in values)


def lookup_movie(client: TmdbClient, group: dict, override=None, previous_tmdb=None):
    """Return (compact tmdb or None, method). Repairs cached records missing genre IDs."""
    candidates = []
    if override:
        candidates.append(("override", str(override)))
    if group.get("tmdbId"):
        candidates.append(("folder-id", str(group["tmdbId"])))
    if isinstance(previous_tmdb, dict) and previous_tmdb.get("id"):
        candidates.append(("cached-id", str(previous_tmdb["id"])))
    seen = set()
    for method, tmdb_id in candidates:
        if tmdb_id in seen:
            continue
        seen.add(tmdb_id)
        raw = client.get(f"/movie/{urllib.parse.quote(tmdb_id)}", language="en-US", append_to_response="credits")
        if raw and raw.get("id"):
            compact = compact_movie(raw)
            # Preserve a known poster if TMDB omits it from a later detail response.
            if (isinstance(previous_tmdb, dict) and str(previous_tmdb.get("id")) == str(compact.get("id"))
                    and not compact.get("poster_path") and previous_tmdb.get("poster_path")):
                compact["poster_path"] = previous_tmdb["poster_path"]
            if has_genre_metadata(compact):
                return compact, method
    found = search_movie(client, group)
    if found:
        detail = client.get(f"/movie/{urllib.parse.quote(str(found['id']))}", language="en-US", append_to_response="credits")
        return (compact_movie(detail) if detail else found), "search"
    return None, "none"


def load_previous(directory) -> dict:
    """Map group key to cached metadata from previously published movie chunks."""
    cache = {}
    if not directory:
        return cache
    for path in sorted(Path(directory).glob("ctgfun-movies-*.json")):
        try:
            rows = json.loads(path.read_text(encoding="utf-8"))
        except ValueError:
            continue
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict) or "tmdb" not in row:
                continue
            key = group_key(row.get("title"), row.get("year"))
            if key.startswith("|"):
                key = "title:" + str(row.get("title")) + key
            if isinstance(row["tmdb"], dict):
                cache[key] = {"tmdb": row["tmdb"], "checked": None}
            elif key not in cache:
                cache[key] = {"tmdb": None, "checked": row.get("tmdbCheckedAt"), "searchVersion": row.get("tmdbSearchVersion")}
    return cache

def recently_checked(checked, today: dt.date, days: int) -> bool:
    try:
        return (today - dt.date.fromisoformat(str(checked))).days < days
    except ValueError:
        return False


def apply_result(group: dict, tmdb, checked=None):
    for row in group["rows"]:
        row["tmdb"] = tmdb
        if tmdb is None and checked:
            row["tmdbCheckedAt"] = checked
            row["tmdbSearchVersion"] = MOVIE_SEARCH_CLEANUP_VERSION
        elif tmdb is not None:
            row.pop("tmdbSearchVersion", None)


def enrich(groups, previous, overrides, client, today=None, workers=6, max_lookups=25000, error_limit=25, deadline=None,
           refresh=False, miss_retry_days=14, log=print):
    """Fill row['tmdb'] on every row of each group. Returns a stats dict."""
    today = today or dt.datetime.now(dt.timezone.utc).date()
    stats = {"reused": 0, "genre-repair": 0, "misses-skipped": 0, "folder-id": 0, "cached-id": 0, "override": 0,
             "search": 0, "none": 0, "errors": 0, "deferred": 0, "stale-kept": 0, "aborted": 0}
    pending = []
    for key, group in groups.items():
        forced = find_override(overrides, key, group)
        old = previous.get(key)
        if old and not refresh:
            if old["tmdb"] and (forced is None or old["tmdb"].get("id") == forced):
                if has_genre_metadata(old["tmdb"]) and bool(str(old["tmdb"].get("overview") or "").strip()):
                    apply_result(group, old["tmdb"])
                    stats["reused"] += 1
                    continue
                # Older FS records sometimes have a TMDB ID but no genre_ids.
                # Re-fetch that exact TMDB ID so genres are restored from /movie/{id}.
                stats["genre-repair"] += 1
            if (old["tmdb"] is None and old.get("searchVersion") == MOVIE_SEARCH_CLEANUP_VERSION
                    and forced is None and not group["tmdbId"] and recently_checked(old["checked"], today, miss_retry_days)):
                apply_result(group, None, old["checked"])
                stats["misses-skipped"] += 1
                continue
        pending.append((key, group, forced, old))

    def keep_previous(group, old):
        if old:
            for row in group["rows"]:
                row["tmdb"] = old["tmdb"]
                if old.get("checked"):
                    row["tmdbCheckedAt"] = old["checked"]
                if old.get("searchVersion") is not None:
                    row["tmdbSearchVersion"] = old["searchVersion"]
                else:
                    row.pop("tmdbSearchVersion", None)

    if len(pending) > max_lookups:
        for key, group, _, old in pending[max_lookups:]:
            keep_previous(group, old)
            stats["deferred"] += 1
        pending = pending[:max_lookups]

    abort = threading.Event()
    failure_lock = threading.Lock()
    failures = {"count": 0}

    def work(item):
        _, group, forced, old = item
        if abort.is_set() or (deadline is not None and time.monotonic() > deadline):
            raise Aborted()
        try:
            old_tmdb = old.get("tmdb") if old else None
            return lookup_movie(client, group, forced, old_tmdb)
        except AuthError:
            abort.set()
            raise
        except Exception:
            # Circuit breaker: during a TMDB outage every lookup would retry with backoff.
            with failure_lock:
                failures["count"] += 1
                if failures["count"] >= error_limit:
                    abort.set()
            raise

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futures = [pool.submit(work, item) for item in pending]
        try:
            for item, future in zip(pending, futures):
                key, group, _, old = item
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
                            log(f"::warning::TMDB lookup failed for {group.get('title')!r}: {error}")
                    if old:
                        keep_previous(group, old)
                        stats["stale-kept"] += 1
                    continue
                stats[method] += 1
                if tmdb is None and old and old.get("tmdb"):
                    # A failed genre refresh must not erase a previously usable poster/title.
                    keep_previous(group, old)
                    stats["stale-kept"] += 1
                else:
                    apply_result(group, tmdb, None if tmdb else today.isoformat())
        except AuthError:
            for future in futures:
                future.cancel()
            raise
    if stats["aborted"]:
        log(f"::warning::TMDB lookups stopped early (outage or time limit): {stats['aborted']} movies were not looked up. "
            "Existing metadata was kept; the next scan continues from here.")
    return stats


def validate_movies(movies):
    seen = set()
    for row in movies:
        url = row.get("directUrl")
        assert url and url not in seen, f"Duplicate or missing movie URL: {url}"
        seen.add(url)
        tmdb = row.get("tmdb")
        if tmdb is None:
            if "tmdbCheckedAt" in row:
                assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(row["tmdbCheckedAt"])), f"Bad tmdbCheckedAt for {url}"
            continue
        assert isinstance(tmdb, dict) and isinstance(tmdb.get("id"), int) and tmdb["id"] > 0, f"Bad tmdb id for {url}"
        assert isinstance(tmdb.get("title"), str), f"Bad tmdb title for {url}"
        assert all(isinstance(i, int) for i in tmdb.get("genre_ids", [])), f"Bad genre_ids for {url}"


def encode(value) -> bytes:
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n    ").encode("utf-8")


def read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return default


def self_test() -> int:
    """Offline checks with a fake TMDB. No network, no credentials."""
    assert group_key("Amélie", 2001) == "amelie|2001" and group_key("#Alive", 2020) == "alive|2020" and group_key("", "") == "|"
    noisy_release = {"title": "7 Dogs Hindi Arabic", "year": 2026,
                     "rows": [{"fileName": "7 Dogs (2026) Hindi Arabic 1080p WEBRip x264 ESub.mp4"}]}
    punjabi_release = {"title": "70 Syaal Punjabi", "year": 2026,
                       "rows": [{"fileName": "70 Syaal (2026) Punjabi 1080p HDTS x264.mp4"}]}
    english_title = {"title": "The English Patient", "year": 1996,
                     "rows": [{"fileName": "The English Patient (1996) 1080p BluRay.mp4"}]}
    assert clean_movie_search_title(noisy_release) == "7 Dogs"
    assert clean_movie_search_title(punjabi_release) == "70 Syaal"
    hq_release = {"title": "Aaha Telugu HQ PreDVD", "year": 2024,
                  "rows": [{"fileName": "Aaha Telugu HQ PreDVD 1080p.mp4"}]}
    dvdscr_release = {"title": "Dream Girl Hindi DVDScr", "year": 2019,
                      "rows": [{"fileName": "Dream Girl Hindi DVDScr XviD.mp4"}]}
    assert clean_movie_search_title(hq_release) == "Aaha"
    assert clean_movie_search_title(dvdscr_release) == "Dream Girl"
    sdtv_release = {"title": "Baadshaho Hindi SDTV-Rip", "year": 2017,
                    "rows": [{"fileName": "Baadshaho (2017) Hindi SDTV-Rip 720p x264.mkv"}]}
    werip_release = {"title": "Love Ke Liye Kuch Bhi Karega WERip Hindi", "year": 2001,
                     "rows": [{"fileName": "Love Ke Liye Kuch Bhi Karega (2001) WERip Hindi 720p x264 AAC.mkv"}]}
    assert clean_movie_search_title(sdtv_release) == "Baadshaho"
    assert clean_movie_search_title(werip_release) == "Love Ke Liye Kuch Bhi Karega"
    dvd_rip_release = {"title": "Ek Deewana Tha Dvd Rip", "year": 2011,
                       "rows": [{"fileName": "Ek_Deewana_Tha_(2011)_1CD_DVDRip.mkv"}]}
    assert clean_movie_search_title(dvd_rip_release) == "Ek Deewana Tha"
    assert clean_movie_search_title(english_title) == "The English Patient"
    ambiguous_english = {"title": "The English", "year": 2020, "rows": [{"fileName": "The English (2020).mp4"}]}
    assert clean_movie_search_title(ambiguous_english) == "The English"
    assert noisy_release["title"] == "7 Dogs Hindi Arabic", "cleanup must not mutate catalogue titles"
    full = compact_movie({"id": 9, "title": "Heat", "release_date": "1995-12-15", "poster_path": "/p.jpg", "vote_average": 7.9876,
                          "genre_ids": [28, 80], "overview": "dropped", "popularity": 50})
    assert full == {"id": 9, "title": "Heat", "release_date": "1995-12-15", "poster_path": "/p.jpg", "vote_average": 8.0, "genre_ids": [28, 80], "overview": "dropped"}, full
    assert compact_movie({"id": 3, "title": "X", "genres": [{"id": 18, "name": "Drama"}]})["genre_ids"] == [18]

    calls = []
    search_queries = []
    movies_db = {"/movie/100": {"id": 100, "title": "Folder Movie", "release_date": "2019-05-01", "genres": [{"id": 35, "name": "Comedy"}], "overview": "A synopsis."},
                 "/movie/300": {"id": 300, "title": "Override Movie", "release_date": "2000-01-01", "genre_ids": [27], "overview": "A synopsis."},
                 "/movie/444": {"id": 444, "title": "Genre Repair", "release_date": "2020-01-01", "genres": [{"id": 28, "name": "Action"}], "overview": "A synopsis."}}
    searches = {
        "Noisy Movie": {"results": [
            {"id": 11, "title": "Noisy Movie", "release_date": "2010-01-01", "genre_ids": [18], "popularity": 99},
            {"id": 12, "title": "Noisy Movie", "release_date": "2021-02-01", "genre_ids": [28], "popularity": 5},
            {"id": 13, "title": "Noisy Movie", "release_date": "2020-12-31", "genre_ids": [12], "popularity": 50, "overview": "A synopsis."}]},
        "Late Result": {"results": []},
        "Unknown Thing": {"results": [{"id": 21, "title": "Something Else", "release_date": "2021-01-01", "genre_ids": [18]}]},
        "7 Dogs": {"results": [{"id": 71, "title": "7 Dogs", "release_date": "2026-01-01", "genre_ids": [18]}]},
        "70 Syaal": {"results": [{"id": 72, "title": "70 Syaal", "release_date": "2026-01-01", "genre_ids": [18]}]},
    }

    def fake_fetch(url, headers):
        parsed = urllib.parse.urlparse(url)
        query = urllib.parse.parse_qs(parsed.query)
        calls.append((parsed.path, query.get("year", [None])[0]))
        if parsed.path.startswith("/3/movie/"):
            body = movies_db.get(parsed.path[2:])
            return (200, json.dumps(body).encode(), {}) if body else (404, b"{}", {})
        if parsed.path == "/3/search/movie":
            title, year = query["query"][0], query.get("year", [None])[0]
            search_queries.append(title)
            body = searches.get(title, {"results": []})
            if title == "Late Result" and year is None:  # only found without the year filter
                body = {"results": [{"id": 31, "title": "Late Result", "release_date": "2018-06-01", "genre_ids": [53], "popularity": 1, "overview": "A synopsis."}]}
            return 200, json.dumps(body).encode(), {}
        return 500, b"{}", {}

    def make_client():
        return TmdbClient(base="https://tmdb.test/3", token="secret", rps=1000, fetch=fake_fetch, sleep=lambda _s: None)

    def row(i, title, year, directory=""):
        return {"id": f"r{i}", "title": title, "year": year, "directUrl": f"https://h/{i}.mp4", "sourceDirectory": directory}

    assert search_movie(make_client(), noisy_release)["id"] == 71
    assert search_queries[-1] == "7 Dogs", search_queries
    assert search_movie(make_client(), punjabi_release)["id"] == 72
    assert search_queries[-1] == "70 Syaal", search_queries
    assert search_movie(make_client(), english_title) is None
    assert search_queries[-1] == "The English Patient", search_queries

    movies = [
        row(1, "Folder Movie", 2019, "Movies/Asian/2019/Folder Movie (2019) [tmdb-100]"),
        row(2, "Noisy Movie Dual audio", 2020),
        row(3, "Noisy Movie Dual audio", 2020),               # second file of the same movie
        row(4, "Late Result", 2018),
        row(5, "Unknown Thing", 2021),
        row(6, "Mystery Title", 2000),
        row(7, "Wrong Id Movie", 2020, "Movies/x/Wrong Id Movie (2020) [tmdb-999]"),
        row(8, "বাংলা সিনেমা", 2020),
        row(9, "আরেকটি ছবি", 2020),
    ]
    groups = build_groups(movies)
    assert len(groups) == 8, f"two files of one movie merge, distinct non-Latin titles stay apart: {len(groups)}"
    stats = enrich(groups, {}, {"Mystery Title (2000)": 300}, make_client(), today=dt.date(2026, 12, 13), log=lambda *_: None)
    by_id = {r["id"]: r for r in movies}
    assert by_id["r1"]["tmdb"]["genre_ids"] == [35], by_id["r1"]
    assert by_id["r2"]["tmdb"]["id"] == 13 and by_id["r3"]["tmdb"]["id"] == 13, "both files of a movie get the same match"
    assert by_id["r4"]["tmdb"]["id"] == 31, "retries without the year filter"
    assert by_id["r5"].get("tmdb") is None and by_id["r5"]["tmdbCheckedAt"] == "2026-12-13", "exact title required; the miss is recorded"
    assert by_id["r6"]["tmdb"]["id"] == 300, "override wins"
    assert by_id["r7"].get("tmdb") is None, "unknown id and no title match stays unmatched"
    assert stats["folder-id"] == 1 and stats["override"] == 1 and stats["search"] == 2, stats
    validate_movies(movies)

    # Existing CTG metadata without genre_ids must be repaired from its exact TMDB ID.
    repair_row = row(10, "Genre Repair", 2020)
    repair_cache = {group_key("Genre Repair", 2020): {
        "tmdb": {"id": 444, "title": "Genre Repair", "release_date": "2020-01-01"},
        "checked": None
    }}
    repair_stats = enrich(build_groups([repair_row]), repair_cache, {}, make_client(), log=lambda *_: None)
    assert repair_row["tmdb"]["genre_ids"] == [28], repair_row
    assert repair_stats["genre-repair"] == 1 and repair_stats["cached-id"] == 1, repair_stats

    import tempfile
    today = dt.date(2026, 12, 13)
    with tempfile.TemporaryDirectory() as tmp:
        cache_rows = [{k: v for k, v in row.items() if k != "tmdbSearchVersion"} for row in movies]
        (Path(tmp) / "ctgfun-movies-0001.json").write_text(json.dumps(cache_rows), encoding="utf-8")
        cache = load_previous(tmp)
    assert sum(1 for v in cache.values() if v["tmdb"]) == 4 and sum(1 for v in cache.values() if v["tmdb"] is None) == 4, cache
    assert all(r.get("tmdb") is None and r.get("tmdbCheckedAt") for r in movies if r["id"] in ("r5", "r7", "r8", "r9")), "misses are recorded"
    fresh = [{k: v for k, v in r.items() if k not in ("tmdb", "tmdbCheckedAt", "tmdbSearchVersion")} for r in movies]
    before = len(calls)
    stats2 = enrich(build_groups(fresh), cache, {"Mystery Title (2000)": 300}, make_client(), today=today + dt.timedelta(days=3), log=lambda *_: None)
    assert stats2["reused"] == 4 and stats2["misses-skipped"] == 0, stats2
    assert len(calls) - before >= 5, ("legacy misses must be retried with the new cleaner", len(calls) - before)

    # Once a miss has been retried with this cleanup version, the normal retry
    # interval applies again. A folder-ID miss is always looked up again.
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / "ctgfun-movies-0001.json").write_text(json.dumps(fresh), encoding="utf-8")
        current_cache = load_previous(tmp)
    before = len(calls)
    stats2b = enrich(build_groups([dict(r) for r in fresh]), current_cache, {"Mystery Title (2000)": 300},
                     make_client(), today=today + dt.timedelta(days=4), log=lambda *_: None)
    assert stats2b["reused"] == 4 and stats2b["misses-skipped"] == 3, stats2b
    assert len(calls) - before >= 1, ("folder-ID misses remain eligible for retry", len(calls) - before)
    stats3 = enrich(build_groups([dict(r) for r in fresh]), current_cache, {}, make_client(), today=today,
                    refresh=True, log=lambda *_: None)
    assert stats3["reused"] == 0, "--refresh looks everything up again"

    # time limit: stop early and keep previous metadata
    timed = [row(100 + i, f"Movie {i}", 2020) for i in range(20)]
    old = {group_key("Movie 0", 2020): {"tmdb": {"id": 1, "title": "Movie 0", "genre_ids": [18], "overview": "A synopsis."}, "checked": None}}
    stats4 = enrich(build_groups(timed), old, {}, make_client(), workers=1, deadline=time.monotonic() - 1, log=lambda *_: None)
    assert stats4["aborted"] == 19 and stats4["reused"] == 1, stats4
    # outage: circuit breaker
    attempts = {"n": 0}

    def down(url, headers):
        attempts["n"] += 1
        raise OSError("network down")
    broken = TmdbClient(base="https://tmdb.test/3", token="secret", rps=1000, retries=0, fetch=down, sleep=lambda _s: None)
    many = [row(1000 + i, f"Show {i}", 2020) for i in range(400)]
    stats5 = enrich(build_groups(many), {}, {}, broken, workers=1, error_limit=5, log=lambda *_: None)
    assert attempts["n"] <= 10 and stats5["aborted"] >= 390, (attempts, stats5)
    # bad credentials
    def unauthorized(url, headers):
        return 401, b"{}", {}
    try:
        enrich(build_groups([row(1, "Any", 2020)]), {}, {}, TmdbClient(base="https://tmdb.test/3", token="x", rps=1000, fetch=unauthorized, sleep=lambda _s: None), log=lambda *_: None)
        raise SystemExit("expected AuthError")
    except AuthError:
        pass
    print("Movie enrichment self-tests passed")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--index", type=Path, default=Path("source/ctgfun-inventory.json"))
    parser.add_argument("--previous", type=Path, help="directory with previously published CTG Fun movie chunks")
    parser.add_argument("--overrides", type=Path, default=Path("scripts/tmdb_movie_overrides.json"))
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--rps", type=float, default=25.0)
    parser.add_argument("--retries", type=int, default=3)
    parser.add_argument("--max-lookups", type=int, default=25000)
    parser.add_argument("--deadline-minutes", type=float, default=25.0, help="stop looking up after this long and continue next run")
    parser.add_argument("--miss-retry-days", type=int, default=14, help="retry movies TMDB could not identify after this many days")
    parser.add_argument("--refresh", action="store_true", help="ignore the cache and look every movie up again")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()

    token = os.environ.get("TMDB_API_READ_ACCESS_TOKEN", "").strip()
    api_key = os.environ.get("TMDB_API_KEY", "").strip()
    if not token and not api_key:
        print("::notice::TMDB credentials are not configured (secret TMDB_API_READ_ACCESS_TOKEN); "
              "skipping movie genre enrichment. The site falls back to on-demand lookups.")
        return 0

    data = read_json(args.index, None)
    movies = data.get("movies") if isinstance(data, dict) else None
    if not isinstance(movies, list) or not movies:
        print(f"::error::{args.index} is missing or has no movies", file=sys.stderr)
        return 1
    overrides = read_json(args.overrides, {})
    overrides = {str(k): v for k, v in overrides.items() if not str(k).startswith("_")} if isinstance(overrides, dict) else {}

    groups = build_groups(movies)
    previous = load_previous(args.previous)
    client = TmdbClient(base=os.environ.get("TMDB_API_BASE", DEFAULT_API_BASE), token=token, api_key=api_key, rps=args.rps, retries=args.retries)
    started = time.monotonic()
    try:
        stats = enrich(groups, previous, overrides, client, today=dt.datetime.now(dt.timezone.utc).date(), workers=args.workers, max_lookups=args.max_lookups,
                       deadline=started + args.deadline_minutes * 60, refresh=args.refresh, miss_retry_days=args.miss_retry_days)
    except AuthError as error:
        print(f"::error::{error}. Check the TMDB_API_READ_ACCESS_TOKEN secret. Publishing continues without new movie metadata.")
        return 1

    try:
        validate_movies(movies)
        payload = encode(data)
    except AssertionError as error:
        print(f"::error::Enriched movie index failed validation, leaving it unchanged: {error}")
        return 1
    temporary = args.index.with_suffix(".json.tmp")
    temporary.write_bytes(payload)
    temporary.replace(args.index)
    matched = sum(1 for group in groups.values() if group["rows"][0].get("tmdb"))
    print(json.dumps({"movies": len(groups), "movieFiles": len(movies), "withTmdb": matched, "withoutTmdb": len(groups) - matched, **stats,
                      "requests": client.requests, "seconds": round(time.monotonic() - started, 1)}))
    if len(groups) - matched:
        print(f"::notice::{len(groups) - matched} movies have no TMDB match yet and appear under 'Other Movies' on the site.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
