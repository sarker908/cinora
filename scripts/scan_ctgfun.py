#!/usr/bin/env python3
"""Inventory movie and TV video files from the five authorised CTG Fun roots.
Never downloads media; it only reads directory listings and records file URLs.
"""
from __future__ import annotations
import argparse, concurrent.futures, hashlib, html, json, posixpath, re, sys, time
import urllib.error, urllib.parse, urllib.request, unicodedata
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

ROOTS = (
    "https://dl.ctgfun.com/",
    "https://movie.ctgfun.com/",
    "https://data.ctgfun.com/",
    "https://ftp.ctgfun.com/",
    "https://media.ctgfun.com/",
)
HOSTS = {urllib.parse.urlsplit(x).hostname for x in ROOTS}
VIDEO_EXTS = {".mp4", ".mkv", ".m4v", ".webm", ".avi", ".mov", ".ts", ".mpg", ".mpeg"}
SKIP_DIRS = {"software", "games", "game", "apps", "application", "android", "windows", "music", "songs"}
EP_RE = re.compile(r"(?i)(?:^|[ ._\-\[])s(\d{1,2})[ ._\-]*e(\d{1,3})(?!\d)")
EP_WORD_RE = re.compile(r"(?i)\b(?:season|series)\s*(\d{1,2})\D{0,8}(?:episode|ep)\s*(\d{1,3})\b")
YEAR_RE = re.compile(r"(?<!\d)(?:19|20)\d{2}(?!\d)")
QUALITY_RE = re.compile(r"(?i)(2160p|4k|1080p|720p|576p|540p|480p|360p|8k)")
UA = "Cinemate-CTGFun-Inventory/1.0 (+https://github.com/sarker908/cinora)"
TIMEOUT = 18
RETRIES = 2
WORKERS = 3
MAX_DIRS = 250000
MAX_SECONDS = 3300
MAX_BYTES = 6 * 1024 * 1024

def norm(value: str) -> str:
    value = unicodedata.normalize("NFKD", urllib.parse.unquote(str(value))).lower()
    chars = []
    for ch in value:
        if 0x0300 <= ord(ch) <= 0x036F and chars and "LATIN" in unicodedata.name(chars[-1], ""):
            continue
        chars.append(ch)
    return "".join(ch for ch in chars if unicodedata.category(ch)[0] in "LMN")

def clean_title(value: str):
    value = urllib.parse.unquote(value)
    value = re.sub(r"\.[a-z0-9]{2,5}$", "", value, flags=re.I)
    value = re.sub(r"[\[\](){}]", " ", value)
    value = re.sub(r"[._]+", " ", value)
    value = re.sub(r"(?i)\b(tmdb[-_ ]?\d+|2160p|4k|1080p|720p|576p|540p|480p|360p|8k|bluray|blu.?ray|web.?dl|web.?rip|hdtv|hdrip|brrip|dvdrip|x264|x265|h264|h265|hevc|av1|aac|dts)\b.*$", "", value)
    value = re.sub(r"\s+", " ", value).strip(" -_.")
    year_match = YEAR_RE.search(value)
    year = int(year_match.group()) if year_match else None
    if year_match:
        value = (value[:year_match.start()] + " " + value[year_match.end():]).strip()
    return re.sub(r"\s+", " ", value).strip(" -_."), year

class ListingParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.links = []
        self.current_href = None
        self.current_text = []
        self.row_text = []
        self.in_row = False
    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag.lower() == "tr":
            self.in_row = True
            self.row_text = []
        if tag.lower() == "a":
            self.current_href = attrs.get("href")
            self.current_text = []
    def handle_data(self, data):
        if self.in_row:
            self.row_text.append(data)
        if self.current_href is not None:
            self.current_text.append(data)
    def handle_endtag(self, tag):
        if tag.lower() == "a" and self.current_href is not None:
            self.links.append((self.current_href, " ".join(self.current_text + self.row_text)))
            self.current_href = None
            self.current_text = []
        if tag.lower() == "tr":
            self.in_row = False

def safe_url(href, current):
    if not href or href.startswith(("#", "javascript:", "mailto:")):
        return None
    parsed = urllib.parse.urlsplit(urllib.parse.urljoin(current, href))
    if parsed.scheme not in ("http", "https") or parsed.hostname not in HOSTS:
        return None
    if parsed.username or parsed.password or ".." in urllib.parse.unquote(parsed.path).split("/"):
        return None
    path = urllib.parse.unquote(parsed.path)
    if not path or path.endswith("/"):
        return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, parsed.query, ""))
    if Path(path).suffix.lower() in VIDEO_EXTS:
        return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, parsed.query, ""))
    return None

def fetch_listing(url):
    last_error = None
    for attempt in range(RETRIES + 1):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,*/*;q=0.8"})
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                final = urllib.parse.urlsplit(response.geturl())
                if final.hostname not in HOSTS:
                    raise RuntimeError("redirected outside approved CTG Fun hosts")
                if response.status != 200:
                    raise RuntimeError("HTTP " + str(response.status))
                body = response.read(MAX_BYTES + 1)
                if len(body) > MAX_BYTES:
                    raise RuntimeError("directory listing exceeded size limit")
                return response.geturl(), body.decode(response.headers.get_content_charset() or "utf-8", "replace")
        except Exception as exc:
            last_error = exc
            if attempt < RETRIES:
                time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(str(last_error)[:300])

def path_parts(url):
    return [urllib.parse.unquote(x) for x in urllib.parse.urlsplit(url).path.strip("/").split("/") if x]

def is_series_path(parts, filename):
    path = "/".join(parts)
    if re.search(r"(?i)(tv[ _-]?series|web[ _-]?series|tv[ _-]?shows|series|season[ _.-]*\d+|\bs\d{1,2}\b)", path):
        return True
    return bool(EP_RE.search(filename) or EP_WORD_RE.search(filename))

def is_series_directory(url):
    return is_series_path(path_parts(url), "")

def make_record(url, root_host, kind):
    parts = path_parts(url)
    filename = parts[-1] if parts else ""
    base, file_year = clean_title(filename)
    quality_match = QUALITY_RE.search(filename)
    quality = ("2160p" if quality_match and quality_match.group(1).lower() == "4k" else quality_match.group(1).lower()) if quality_match else None
    if kind == "movie":
        candidates = [p for p in reversed(parts[:-1]) if norm(p) not in {"movies", "movie", "english", "hindi", "indian", "bengali", "bangla", "foreign", "asian", "southindian", "others", "disk1", "disk2", "disk3", "disk4", "disk5", "disk6", "disk7", "disk8", "disk9", "disk10", "disk11"} and not YEAR_RE.fullmatch(p)]
        folder_title, folder_year = clean_title(candidates[0]) if candidates else ("", None)
        title = folder_title or base
        year = folder_year or file_year
        key = norm(title) + ":" + str(year or "")
        return {"kind":"movie","id":hashlib.sha1(("movie:"+key).encode()).hexdigest()[:16],"title":title,"year":year,"fileName":filename,"directUrl":url,"sourceHost":root_host,"extension":Path(filename).suffix.lower().lstrip("."),"quality":quality,"sourceDirectory":"/".join(parts[:-1])}
    show_parts = parts[:-1]
    season_index = next((i for i, part in enumerate(show_parts) if re.search(r"(?i)(season[ _.-]*\d+|specials|\bs\d{1,2}\b)", part)), None)
    if season_index is not None:
        show_parts = show_parts[:season_index]
    show_candidates = [p for p in reversed(show_parts) if norm(p) not in {"tvseries", "tvshows", "series", "english", "hindi", "indian", "disk1", "disk2", "disk3", "disk4", "disk5", "disk6", "disk7", "disk8", "disk9", "disk10", "disk11"}]
    # Keep the folder's original series title intact. Release/language cleanup
    # belongs only in the TMDB search query, never in the published source title.
    show_title = str(show_candidates[0] if show_candidates else Path(filename).stem).strip()
    year_match = YEAR_RE.search(show_title)
    show_year = int(year_match.group(1)) if year_match else file_year
    ep_match = EP_RE.search(filename) or EP_WORD_RE.search(filename)
    season = int(ep_match.group(1)) if ep_match else None
    episode = int(ep_match.group(2)) if ep_match else None
    if season is None:
        sm = re.search(r"(?i)season[ _.-]*(\d+)", "/".join(parts[:-1]))
        season = int(sm.group(1)) if sm else 1
    return {"kind":"episode","showId":hashlib.sha1(("show:"+norm(show_title)+":"+str(show_year or "")).encode()).hexdigest()[:16],"showTitle":show_title,"showYear":show_year,"seasonNumber":season,"episodeNumber":episode,"fileName":filename,"directUrl":url,"sourceHost":root_host,"extension":Path(filename).suffix.lower().lstrip("."),"quality":quality,"sourceDirectory":"/".join(parts[:-1])}

def save_checkpoint(path, queue, seen, files, errors, last_dir):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({
        "queue": queue, "seen": sorted(seen), "files": files,
        "errors": errors, "lastScannedDirectory": last_dir
    }, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)

def scan(output: Path, checkpoint: Path, movies_only: bool = False, series_only: bool = False):
    started = time.monotonic()
    if movies_only and series_only:
        raise ValueError("--movies-only and --series-only cannot be used together")
    if checkpoint.exists():
        state = json.loads(checkpoint.read_text(encoding="utf-8"))
        if state.get("queue"):
            queue = state["queue"]
            if movies_only:
                queue = [url for url in queue if not is_series_directory(url)]
            seen = set(state["seen"])
            files = state["files"]
            if movies_only:
                files = {url: row for url, row in files.items() if row.get("kind") == "movie"}
            elif series_only:
                files = {url: row for url, row in files.items() if row.get("kind") == "episode"}
            # Migrate stored IDs after switching to Unicode-aware title normalization.
            for record in files.values():
                if record.get("kind") == "movie":
                    key = norm(record.get("title", "")) + ":" + str(record.get("year") or "")
                    record["id"] = hashlib.sha1(("movie:" + key).encode()).hexdigest()[:16]
                elif record.get("kind") == "episode":
                    key = norm(record.get("showTitle", "")) + ":" + str(record.get("showYear") or "")
                    record["showId"] = hashlib.sha1(("show:" + key).encode()).hexdigest()[:16]
            errors = state["errors"]
            last_dir = state.get("lastScannedDirectory")
            print(json.dumps({"resumed": True, "lastScannedDirectory": last_dir,
                              "directoriesScanned": len(seen), "queued": len(queue)}), flush=True)
        else:
            # A completed sweep remains on disk as an audit checkpoint. Start a new
            # sweep on the next scheduled run instead of silently doing zero work.
            queue, seen, files, errors, last_dir = list(ROOTS), set(), {}, [], None
            print(json.dumps({"resumed": False, "newSweep": True}), flush=True)
    else:
        queue, seen, files, errors, last_dir = list(ROOTS), set(), {}, [], None
    while queue:
        if time.monotonic() - started >= MAX_SECONDS:
            errors.append({"url":"scan","error":"maximum scan time reached"})
            break
        if len(seen) >= MAX_DIRS:
            errors.append({"url":"scan","error":"maximum directory count reached"})
            break
        batch = []
        while queue and len(batch) < WORKERS:
            url = queue.pop(0)
            if url not in seen:
                seen.add(url)
                batch.append(url)
        with concurrent.futures.ThreadPoolExecutor(max_workers=WORKERS) as pool:
            futures = {url: pool.submit(fetch_listing, url) for url in batch}
            for url in batch:
                host = urllib.parse.urlsplit(url).hostname
                try:
                    final_url, source = futures[url].result()
                    parser = ListingParser()
                    parser.feed(source)
                    for href, row_text in parser.links:
                        target = urllib.parse.urljoin(final_url, href)
                        parsed = urllib.parse.urlsplit(target)
                        path = urllib.parse.unquote(parsed.path)
                        name = path.rstrip("/").split("/")[-1]
                        if name in ("", ".", "..") or name.startswith("."):
                            continue
                        if path.endswith("/"):
                            if norm(name) in SKIP_DIRS:
                                continue
                            child = safe_url(href, final_url)
                            if child and (not movies_only or not is_series_directory(child)) and child not in seen and child not in queue:
                                queue.append(child)
                            continue
                        media_url = safe_url(href, final_url)
                        if not media_url:
                            continue
                        parts = path_parts(media_url)
                        kind = "series" if is_series_path(parts, name) else "movie"
                        if movies_only and kind == "series":
                            continue
                        if series_only and kind != "series":
                            continue
                        record = make_record(media_url, host, "episode" if kind == "series" else "movie")
                        files[media_url] = record
                except Exception as exc:
                    errors.append({"url":url,"error":str(exc)[:300]})
                last_dir = url
        save_checkpoint(checkpoint, queue, seen, files, errors, last_dir)
        if len(seen) % 100 == 0:
            print(json.dumps({"directoriesScanned":len(seen),"videoFiles":len(files),"queued":len(queue),"errors":len(errors)}), flush=True)
    movie_files = [x for x in files.values() if x["kind"] == "movie"]
    episode_files = [x for x in files.values() if x["kind"] == "episode"]
    unique_movies = {}
    for item in movie_files:
        key = norm(item["title"]) + ":" + str(item.get("year") or "")
        unique_movies.setdefault(key, item)
    unique_shows = {}
    unique_episodes = set()
    for item in episode_files:
        key = norm(item["showTitle"]) + ":" + str(item.get("showYear") or "")
        unique_shows.setdefault(key, item)
        unique_episodes.add((key, item.get("seasonNumber"), item.get("episodeNumber"), norm(item["fileName"])))
    result = {
        "schemaVersion":1,
        "source":"CTG Fun",
        "roots":list(ROOTS),
        "complete":not errors and not queue,
        "updatedAt":datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00","Z"),
        "stats":{
            "directoriesScanned":len(seen),
            "videoFiles":len(files),
            "movieFiles":len(movie_files),
            "uniqueMovies":len(unique_movies),
            "episodeFiles":len(episode_files),
            "uniqueEpisodes":len(unique_episodes),
            "uniqueShows":len(unique_shows),
            "errors":len(errors),
            "queuedDirectories":len(queue),
            "lastScannedDirectory": last_dir
        },
        "movies":sorted(movie_files,key=lambda x:(x["title"].casefold(),x.get("year") or 0,x["sourceHost"])),
        "episodes":sorted(episode_files,key=lambda x:(x["showTitle"].casefold(),x["seasonNumber"],x["episodeNumber"] or 0,x["sourceHost"])),
        "scanErrors":errors[:500]
    }
    output.parent.mkdir(parents=True,exist_ok=True)
    output.write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf-8")
    print(json.dumps({"complete":result["complete"],**result["stats"]},indent=2),flush=True)
    if not files:
        raise RuntimeError("No video files discovered; check BDIX reachability and listing format")
    # Keep the completed checkpoint as an audit trail. The next scan can resume
    # from the same independent state without touching the other media type.
    return result

def self_test():
    p = ListingParser()
    p.feed('<table><tr><td><a href="disk1/">disk1/</a></td></tr><tr><td><a href="film.mp4">film.mp4</a></td></tr></table>')
    assert len(p.links) == 2
    assert safe_url("disk1/","https://movie.ctgfun.com/") == "https://movie.ctgfun.com/disk1/"
    assert safe_url("https://example.com/a.mp4","https://movie.ctgfun.com/") is None
    assert is_series_path(["disk1","TV Series","Show","Season 1","Show S01E01.mkv"],"Show S01E01.mkv")
    assert not is_series_path(["disk1","English Movies","2024","Film.mkv"],"Film.mkv")
    assert make_record("https://movie.ctgfun.com/disk1/English/Film.2024.1080p.mp4","movie.ctgfun.com","movie")["kind"] == "movie"
    episode = make_record("https://movie.ctgfun.com/TV%20Series/Dark/Season%201/Dark.S01E02.1080p.mkv", "movie.ctgfun.com", "episode")
    assert episode["kind"] == "episode" and episode["seasonNumber"] == 1 and episode["episodeNumber"] == 2
    raw_title = make_record("https://movie.ctgfun.com/TV%20Series/Dark%20Hindi/Season%201/Dark.S01E02.1080p.mkv", "movie.ctgfun.com", "episode")
    assert raw_title["showTitle"] == "Dark Hindi", "stored series titles must not be cleaned for TMDB queries"
    assert norm("বাংলা সিনেমা") == "বাংলাসিনেমা"
    assert norm("Amélie") == "amelie"
    print("CTG Fun scanner self-tests passed")

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--output", default="data/ctgfun-inventory.json")
    parser.add_argument("--checkpoint", default=".ctgfun-state/checkpoint.json")
    parser.add_argument("--movies-only", action="store_true", help="Store movie files only; use an independent checkpoint")
    parser.add_argument("--series-only", action="store_true", help="Store episode files only; use an independent checkpoint")
    args = parser.parse_args()
    if args.self_test:
        self_test()
    else:
        scan(Path(args.output), Path(args.checkpoint), movies_only=args.movies_only, series_only=args.series_only)
