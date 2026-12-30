#!/usr/bin/env python3
"""Build a chunked CTG Fun catalogue using Cinemate's lazy-loading format."""
import argparse
import hashlib
import json
import re
import sys
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

from json_sharding import write_list_shards, write_mapping_shards_indexed


def norm(value):
    text = unicodedata.normalize("NFKD", str(value or "")).lower()
    chars = []
    for ch in text:
        if 0x0300 <= ord(ch) <= 0x036F and chars and "LATIN" in unicodedata.name(chars[-1], ""):
            continue
        chars.append(ch)
    return "".join(ch for ch in chars if unicodedata.category(ch)[0] in "LMN")



MOVIE_GENRES = {
    28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy",
    80: "Crime", 99: "Documentary", 18: "Drama", 10751: "Family",
    14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music",
    9648: "Mystery", 10749: "Romance", 878: "Science Fiction",
    10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western",
}


def movie_genre_ids(movie):
    tmdb = movie.get("tmdb") if isinstance(movie.get("tmdb"), dict) else {}
    values = tmdb.get("genre_ids") or [g.get("id") for g in tmdb.get("genres", []) if isinstance(g, dict)]
    return sorted({int(value) for value in values if str(value).isdigit() and int(value) in MOVIE_GENRES})


def compact_shelf_movie(movie, include_sources=False):
    tmdb = movie.get("tmdb") if isinstance(movie.get("tmdb"), dict) else {}
    item = {
        "id": "ctg-" + str(movie["id"]), "title": movie["title"],
        "year": movie.get("year"), "addedAt": movie.get("addedAt", ""),
        "source_count": len(movie.get("sources", [])),
        "tmdb": {
            "id": tmdb.get("id"), "title": tmdb.get("title") or movie["title"],
            "release_date": tmdb.get("release_date", ""),
            "poster_path": tmdb.get("poster_path"), "vote_average": tmdb.get("vote_average", 0),
            "genre_ids": movie_genre_ids(movie),
        } if tmdb.get("id") else None,
    }
    if include_sources:
        item["sources"] = [
            {"id": "ctg-" + str(movie["id"]) + "-" + str(i), "directUrl": row.get("directUrl", ""),
             "fileName": row.get("fileName", ""), "quality": row.get("quality", ""),
             "sourceHost": row.get("sourceHost", ""), "provider": "CTG Fun"}
            for i, row in enumerate(movie.get("sources", [])) if row.get("directUrl")
        ]
    return item


def slugify(value):
    slug = re.sub(r"[^a-z0-9]+", "-", str(value).lower()).strip("-")
    return slug or "other"


def compact_tv_show(show):
    tmdb = show.get("tmdb") if isinstance(show.get("tmdb"), dict) else {}
    ids = tmdb.get("genre_ids") or [g.get("id") for g in tmdb.get("genres", []) if isinstance(g, dict)]
    genre_ids = sorted({int(value) for value in ids if str(value).isdigit() and int(value) in TV_GENRES})
    return {
        "id": str(show["id"]), "title": show.get("title", ""), "year": show.get("year"),
        "episodeCount": show.get("episodeCount", 0), "seasonNumbers": show.get("seasonNumbers", []),
        "addedAt": show.get("addedAt", ""),
        "tmdb": {
            "id": tmdb.get("id"), "name": tmdb.get("name") or tmdb.get("title") or show.get("title", ""),
            "first_air_date": tmdb.get("first_air_date") or tmdb.get("release_date", ""),
            "poster_path": tmdb.get("poster_path"), "backdrop_path": tmdb.get("backdrop_path"),
            "vote_average": tmdb.get("vote_average", 0),
            "genre_ids": genre_ids,
        } if tmdb.get("id") else None,
    }


TV_GENRES = {
    10759: "Action & Adventure", 16: "Animation", 35: "Comedy", 80: "Crime",
    99: "Documentary", 18: "Drama", 10751: "Family", 10762: "Kids",
    9648: "Mystery", 10763: "News", 10764: "Reality", 10765: "Sci-Fi & Fantasy",
    10766: "Soap", 10767: "Talk", 10768: "War & Politics", 37: "Western",
}
FEATURED_TV_BY_PLATFORM = {
    "Netflix": ["Dark", "Stranger Things", "The Witcher", "Money Heist", "Squid Game", "Black Mirror", "Narcos", "Ozark", "The Crown", "Peaky Blinders", "Mindhunter", "The Queen's Gambit", "Alice in Borderland", "Wednesday", "One Piece", "The Sandman", "The Umbrella Academy", "The Haunting of Hill House", "The Glory", "The Night Agent"],
    "Prime Video": ["The Boys", "The Family Man", "Panchayat", "Reacher", "The Expanse", "Invincible", "Fleabag", "The Marvelous Mrs. Maisel", "Fallout", "Good Omens"],
    "Max / HBO": ["Game of Thrones", "The Last of Us", "Succession", "The Sopranos", "The Wire", "Chernobyl", "House of the Dragon", "The Penguin", "True Detective", "Band of Brothers"],
    "Disney+": ["The Mandalorian", "Loki", "WandaVision", "Moon Knight", "Andor"],
    "Apple TV+": ["Severance", "Ted Lasso", "Silo", "Slow Horses", "For All Mankind"],
}


def build_genre_indexes(movies, out, updated_at, tv_shows=None):
    """Write small, content-addressed home indexes for CTG Fun movies and TV."""
    out.mkdir(parents=True, exist_ok=True)
    today = datetime.now(timezone.utc).date()
    grouped = {name: [] for name in MOVIE_GENRES.values()}
    unclassified = []
    compact_by_id = {}
    without_genre_count = 0
    for movie in movies:
        ids = movie_genre_ids(movie)
        compact = compact_shelf_movie(movie, include_sources=False)
        compact_by_id[compact["id"]] = compact
        if not ids:
            without_genre_count += 1
        release_date = str((movie.get("tmdb") or {}).get("release_date") or
                           (str(movie.get("year")) + "-01-01" if movie.get("year") else ""))
        if release_date and release_date[:10] <= today.isoformat():
            if ids:
                for genre_id in ids:
                    grouped[MOVIE_GENRES[genre_id]].append(compact)
            else:
                unclassified.append(compact)

    def movie_sort(rows):
        return sorted(rows, key=lambda item: (
            str((item.get("tmdb") or {}).get("release_date") or str(item.get("year") or "") + "-01-01"),
            item.get("title", "").casefold()
        ), reverse=True)

    genres = []
    for name in sorted(grouped, key=str.casefold):
        rows = movie_sort(grouped[name])
        if rows:
            genres.append({
                "id": next(key for key, value in MOVIE_GENRES.items() if value == name),
                "name": name, "count": len(rows), "items": rows[:10],
            })
    unclassified = movie_sort(unclassified)
    cutoff = (today - timedelta(days=7)).isoformat()
    recent = [item for item in compact_by_id.values()
              if item.get("addedAt") and item.get("tmdb") and item["tmdb"].get("id")
              and cutoff <= item["addedAt"][:10] <= today.isoformat()]
    recent.sort(key=lambda item: (item.get("addedAt", ""), item.get("title", "").casefold()), reverse=True)
    movie_index = {
        "schemaVersion": 1, "updatedAt": updated_at, "homeLimit": 10,
        "recentlyAdded": {"count": len(recent), "items": recent[:10]},
        "genres": genres,
        "other": {"name": "Other Movies", "count": len(unclassified), "items": unclassified[:10]},
        "stats": {"movies": len(movies), "withoutGenre": without_genre_count},
    }
    movie_bytes = json.dumps(movie_index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    movie_name = "ctgfun-home-index-" + hashlib.sha256(movie_bytes).hexdigest()[:16] + ".json"
    (out / movie_name).write_bytes(movie_bytes)

    shows = [show for show in (tv_shows or []) if isinstance(show, dict)]
    compact_shows = [compact_tv_show(show) for show in shows]
    by_title = {norm(show.get("title")): show for show in compact_shows}
    featured = []
    for platform, titles in FEATURED_TV_BY_PLATFORM.items():
        items = [by_title[norm(title)] for title in titles if norm(title) in by_title]
        if items:
            featured.append({"name": platform, "count": len(items), "items": items[:10]})
    tv_groups = {}
    other_shows = []
    for source, compact in zip(shows, compact_shows):
        tmdb = compact.get("tmdb") or {}
        source_dir = str(source.get("sourceDirectory") or "").replace("\\", "/")
        if source.get("excludeFromGenres") is True or source_dir.startswith("TV-Series/Pakistani-TV-Series"):
            other_shows.append(compact)
            continue
        ids = tmdb.get("genre_ids") or []
        names = [TV_GENRES[value] for value in ids if value in TV_GENRES]
        if not names:
            other_shows.append(compact)
        for name in names:
            tv_groups.setdefault(name, []).append(compact)

    def tv_sort(rows):
        return sorted(rows, key=lambda item: (
            str(item.get("addedAt") or ""),
            str((item.get("tmdb") or {}).get("first_air_date") or ""),
            str(item.get("title") or "").casefold()
        ), reverse=True)

    tv_genres = [
        {"name": name, "count": len(rows), "items": tv_sort(rows)[:10]}
        for name, rows in sorted(tv_groups.items(), key=lambda pair: pair[0].casefold()) if rows
    ]
    other_shows = tv_sort(other_shows)
    tv_index = {
        "schemaVersion": 1, "updatedAt": updated_at, "homeLimit": 10,
        "count": len(compact_shows), "featured": featured, "genres": tv_genres,
        "other": {"name": "Other Shows" if tv_genres else "All Shows",
                  "count": len(other_shows), "items": other_shows[:10]},
    }
    tv_bytes = json.dumps(tv_index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    tv_name = "ctgfun-tv-home-index-" + hashlib.sha256(tv_bytes).hexdigest()[:16] + ".json"
    (out / tv_name).write_bytes(tv_bytes)
    return movie_name, tv_name


def build_indexes_from_output(out, cache_out):
    """Build browser indexes and retain private TMDB lookup state for the next publish."""
    manifest_path = out / "ctgfun-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    grouped = {}
    for filename in manifest["chunks"]["movies"]:
        rows = json.loads((out / filename).read_text(encoding="utf-8"))
        for row in rows:
            key = str(row.get("id") or "")
            if not key:
                continue
            movie = grouped.setdefault(key, {
                "id": key, "title": row.get("title", ""), "year": row.get("year"),
                "addedAt": row.get("addedAt", ""), "tmdb": row.get("tmdb"), "sources": [],
            })
            if row.get("directUrl"):
                movie["sources"].append(row)
    show_files = manifest.get("tvShowChunks") or [manifest["tvShows"]]
    shows = []
    for filename in show_files:
        rows = json.loads((out / filename).read_text(encoding="utf-8"))
        if not isinstance(rows, list):
            raise ValueError(f"TV show shard is not a JSON list: {filename}")
        shows.extend(rows)
    # Restore synopses from the separate public sidecar chunks before caching the
    # full TMDB lookup record privately for the next publish and SEO generation.
    overview_by_tmdb_id = {}
    for filename in manifest.get("tvOverviewChunks", []):
        chunk = json.loads((out / filename).read_text(encoding="utf-8"))
        if not isinstance(chunk, dict):
            raise ValueError(f"TV overview chunk is not an object: {filename}")
        overview_by_tmdb_id.update({str(key): str(value) for key, value in chunk.items() if str(value).strip()})
    for show in shows:
        tmdb = show.get("tmdb")
        if isinstance(tmdb, dict) and tmdb.get("id") is not None:
            overview = overview_by_tmdb_id.get(str(tmdb["id"]))
            if overview:
                tmdb["overview"] = overview
    movie_index_name, tv_index_name = build_genre_indexes(
        list(grouped.values()), out, manifest.get("updatedAt"), shows
    )

    cache_out.mkdir(parents=True, exist_ok=True)
    private_movie_rows = []
    public_movie_rows = []
    for filename in manifest["chunks"]["movies"]:
        rows = json.loads((out / filename).read_text(encoding="utf-8"))
        private_movie_rows.extend(rows)
        for row in rows:
            public_row = dict(row)
            public_row.pop("tmdbCheckedAt", None)
            public_row.pop("tmdbSearchVersion", None)
            public_movie_rows.append(public_row)
    cache_chunks = write_list_shards(private_movie_rows, cache_out, "ctgfun-movie-cache")
    public_movie_chunks = write_list_shards(public_movie_rows, out, "ctgfun-movies")
    manifest["chunks"]["movies"] = public_movie_chunks
    cache_tv_chunks = write_list_shards(shows, cache_out, "ctgfun-tv-cache")
    for show in shows:
        tmdb = show.get("tmdb")
        if isinstance(tmdb, dict):
            tmdb.pop("overview", None)
        show.pop("tmdbCheckedAt", None)
        show.pop("tmdbSearchVersion", None)
    public_tv_chunks = write_list_shards(shows, out, "ctgfun-tvshows")
    if not public_tv_chunks:
        raise ValueError("TV index sharding produced no public shards.")
    manifest["tvShowChunks"] = public_tv_chunks
    manifest["tvShows"] = public_tv_chunks[0]

    cache_manifest = {"schemaVersion": 2, "movieChunks": cache_chunks,
                      "tvShowChunks": cache_tv_chunks, "tvShows": cache_tv_chunks[0] if cache_tv_chunks else ""}
    (cache_out / "ctgfun-publish-cache-manifest.json").write_text(
        json.dumps(cache_manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
    )
    manifest["genreIndex"] = movie_index_name
    manifest["tvHomeIndex"] = tv_index_name
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    return manifest


def clean_show_group_title(value):
    """Normalize release-labelled folder variants for grouping, not for display."""
    original = re.sub(r"\s+", " ", str(value or "")).strip()
    text = original
    noise = re.compile(
        r"\s*(?:\((?:19|20)\d{2}\)|"
        r"dual[ -]?audio|multi[ -]?audio|hindi[ -]?dubbed|"
        r"hindi|english|bangla|bengali|tamil|telugu|malayalam|kannada|urdu|korean|japanese|chinese|"
        r"dubbed|subbed|web[ -]?dl|webrip|bluray|dvdrip|brrip|hdrip|hdtv|sdtv|camrip|"
        r"2160p|1080p|720p|480p|4k|10bit|hdr|aac|dts|x264|x265|hevc)\s*$",
        re.IGNORECASE,
    )
    for _ in range(8):
        stripped = noise.sub("", text).strip(" ._-")
        if not stripped or stripped == text:
            break
        text = stripped
    return text or original


def show_parts(row):
    title = str(row.get("showTitle") or "").strip()
    if title:
        return title, row.get("showYear"), int(row.get("seasonNumber") or 1), int(row.get("episodeNumber") or 0)
    stem = Path(row.get("fileName", "")).stem
    match = re.search(r"(?i)\bS(\d{1,2})[ ._-]*E(\d{1,3})\b", stem)
    if match:
        prefix = stem[:match.start()].strip(" ._-")
        year_match = re.search(r"\(((?:19|20)\d{2})\)", prefix)
        year = int(year_match.group(1)) if year_match else None
        prefix = re.sub(r"\s*\(?((?:19|20)\d{2})\)?\s*$", "", prefix).strip(" ._-")
        if len(prefix) > 1:
            return prefix, year, int(match.group(1)), int(match.group(2))
    folder = str(row.get("sourceDirectory", "")).split("/")[-1]
    year_match = re.search(r"\(((?:19|20)\d{2})\)", folder)
    year = int(year_match.group(1)) if year_match else row.get("showYear")
    folder = re.sub(r"(?i)\s*(?:season|series)\s*\d+.*$", "", folder)
    folder = re.sub(r"\s*\(?((?:19|20)\d{2})\)?\s*$", "", folder).strip(" ._-")
    return folder or "Unknown series", year, int(row.get("seasonNumber") or 1), int(row.get("episodeNumber") or 0)


def build(data, out, first_seen_path=None):
    out.mkdir(parents=True, exist_ok=True)
    movies = {}
    for row in data.get("movies", []):
        title = str(row.get("title") or "").strip()
        if not title or not row.get("directUrl"):
            continue
        year = row.get("year")
        key = norm(title) + "|" + str(year or "")
        movie = movies.setdefault(key, {"id": hashlib.sha1(key.encode()).hexdigest()[:16], "title": title, "year": year, "sources": [], "tmdb": row.get("tmdb")})
        if not movie.get("tmdb") and isinstance(row.get("tmdb"), dict):
            movie["tmdb"] = row["tmdb"]
        movie["sources"].append(row)

    history_exists = bool(first_seen_path and first_seen_path.exists())
    history = {}
    if first_seen_path and history_exists:
        history = json.loads(first_seen_path.read_text(encoding="utf-8"))
        if not isinstance(history, dict):
            raise ValueError("First-seen history must be a JSON object; refusing to reset it.")
    today = datetime.now(timezone.utc).date().isoformat()
    for movie in movies.values():
        if movie["id"] not in history:
            history[movie["id"]] = today if history_exists else ""
        movie["addedAt"] = history.get(movie["id"], "")

    shows = {}
    for row in data.get("episodes", []):
        if not isinstance(row, dict) or not row.get("directUrl"):
            continue
        title, year, season, number = show_parts(row)
        group_title = clean_show_group_title(title)
        key = norm(group_title) + "|" + str(year or "")
        show_id = hashlib.sha1(("show:" + key).encode()).hexdigest()[:16]
        show = shows.setdefault(key, {
            "id": show_id, "title": title, "year": year, "episodes": {},
            "tmdb": row.get("tmdb"), "tmdbId": row.get("tmdbId") or "",
            "sourceDirectory": row.get("sourceDirectory") or "",
        })
        if not show.get("tmdb") and isinstance(row.get("tmdb"), dict):
            show["tmdb"] = row["tmdb"]
        episode_number = int(number or 0)
        fallback = norm(Path(str(row.get("fileName") or "")).stem) if episode_number <= 0 else ""
        episode_key = (int(season or 1), episode_number, fallback)
        episode = show["episodes"].setdefault(episode_key, {
            "id": hashlib.sha1((show_id + ":" + ":".join(map(str, episode_key))).encode()).hexdigest()[:16],
            "seasonNumber": int(season or 1), "episodeNumber": episode_number,
            "episodeTitle": row.get("episodeTitle") or row.get("fileName") or ("Episode " + str(episode_number)),
            "fileName": row.get("fileName") or "", "sources": [],
        })
        if row.get("directUrl") and not any(source.get("directUrl") == row["directUrl"] for source in episode["sources"]):
            episode["sources"].append({
                "id": hashlib.sha1((episode["id"] + ":" + row["directUrl"]).encode()).hexdigest()[:16],
                "directUrl": row["directUrl"], "fileName": row.get("fileName") or "",
                "sourceHost": row.get("sourceHost") or "", "extension": row.get("extension") or "",
                "quality": row.get("quality") or "", "provider": "CTG Fun",
            })

    movie_rows = []
    for movie in movies.values():
        seen = set()
        for source in movie["sources"]:
            url = source.get("directUrl")
            if url and url not in seen:
                seen.add(url)
                movie_rows.append({"id": movie["id"], "title": movie["title"], "year": movie["year"], "addedAt": movie["addedAt"], "tmdb": movie.get("tmdb"), "tmdbCheckedAt": source.get("tmdbCheckedAt"), "tmdbSearchVersion": source.get("tmdbSearchVersion"), **{k: source.get(k) for k in ("directUrl", "fileName", "sourceHost", "extension", "quality", "sourceDirectory")}})
    movie_rows.sort(key=lambda x: (x["title"].casefold(), x.get("year") or 0, x.get("fileName") or ""))
    movie_chunks = write_list_shards(movie_rows, out, "ctgfun-movies")

    show_rows, episode_payload = [], {}
    show_items = sorted(shows.values(), key=lambda x: x["title"].casefold())
    for show in show_items:
        episodes = sorted(show["episodes"].values(), key=lambda x: (x["seasonNumber"], x["episodeNumber"], x["fileName"]))
        for episode in episodes:
            def quality_rank(source):
                match = re.search(r"\d+", source.get("quality", ""))
                return int(match.group()) if match else 0
            episode["sources"].sort(key=lambda source: (-quality_rank(source), source.get("sourceHost", "")))
            primary = episode["sources"][0] if episode["sources"] else {}
            episode.update({k: primary.get(k) for k in ("directUrl", "fileName", "sourceHost", "extension", "quality")})
        episode_payload[show["id"]] = episodes
        seasons = sorted({int(ep["seasonNumber"]) for ep in episodes})
        show_rows.append({
            "id": show["id"], "title": show["title"], "year": show["year"],
            "episodeCount": len(episodes), "seasonNumbers": seasons, "episodesLoaded": False,
            "tmdbId": show.get("tmdbId") or "", "tmdb": show.get("tmdb"),
            "tmdbCheckedAt": show.get("tmdbCheckedAt"), "tmdbSearchVersion": show.get("tmdbSearchVersion"),
            "sourceDirectory": show.get("sourceDirectory") or "",
        })
    _, episode_chunk_by_show = write_mapping_shards_indexed(episode_payload, out, "ctgfun-episodes")
    show_chunks = {show_id: [episode_chunk_by_show[show_id]] for show_id in episode_payload}

    (out / "ctgfun-tvshows.json").write_text(json.dumps(show_rows, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    stats = data.get("stats", {})
    movies_without_genre = sum(not movie_genre_ids(movie) for movie in movies.values())
    movies_with_tmdb = sum(bool((movie.get("tmdb") or {}).get("id")) for movie in movies.values())
    movies_with_poster = sum(bool((movie.get("tmdb") or {}).get("poster_path")) for movie in movies.values())
    shows_with_tmdb = sum(bool((show.get("tmdb") or {}).get("id")) for show in shows.values())
    shows_without_genre = sum(not (show.get("tmdb") or {}).get("genre_ids") for show in shows.values())
    manifest = {"schemaVersion": 2, "source": "CTG Fun", "complete": bool(data.get("complete")), "updatedAt": data.get("updatedAt"), "moviesWithoutGenre": movies_without_genre, "stats": {"movies": len(movies), "movieFiles": len(movie_rows), "moviesWithTmdb": movies_with_tmdb, "moviesWithPoster": movies_with_poster, "moviesWithoutGenre": movies_without_genre, "shows": len(shows), "showsWithTmdb": shows_with_tmdb, "unmatchedShows": len(shows) - shows_with_tmdb, "showsWithoutGenre": shows_without_genre, "episodes": sum(len(x["episodes"]) for x in shows.values()), "episodeSources": sum(len(ep["sources"]) for show in shows.values() for ep in show["episodes"].values()), "scanErrors": len(data.get("scanErrors", [])) + len(data.get("seriesScanErrors", [])), "directoriesScanned": stats.get("directoriesScanned", 0), "directoriesRemaining": stats.get("queuedDirectories", 0), "seriesScanComplete": stats.get("seriesScanComplete", False)}, "chunks": {"movies": movie_chunks}, "tvShows": "ctgfun-tvshows.json", "showChunks": show_chunks}
    (out / "ctgfun-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    if first_seen_path:
        first_seen_path.parent.mkdir(parents=True, exist_ok=True)
        first_seen_path.write_text(json.dumps(history, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(json.dumps(manifest["stats"]))


def self_test():
    assert "overview" not in compact_tv_show({"id": "show", "title": "Show", "tmdb": {"id": 7, "name": "Show", "overview": "Full synopsis"}})["tmdb"]
    assert "overview" not in compact_shelf_movie({"id": "movie", "title": "Movie", "sources": [], "tmdb": {"id": 8, "title": "Movie", "overview": "Full synopsis"}})["tmdb"]
    assert norm("বাংলা সিনেমা") == "বাংলাসিনেমা"
    assert norm("Amélie") == "amelie"
    assert norm("ภาพยนตร์ไทย") == "ภาพยนตร์ไทย"
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        source = {"complete": False, "stats": {}, "movies": [{"title": "বাংলা সিনেমা", "year": 2024, "directUrl": "https://movie.ctgfun.com/a.mp4", "tmdb": {"id": 9, "title": "বাংলা সিনেমা", "genre_ids": [28], "poster_path": "/bangla.jpg"}, "tmdbCheckedAt": "2026-12-29", "tmdbSearchVersion": 4}], "episodes": []}
        first, second = root / "first", root / "second"
        build(source, first, root / "history.json")
        first_manifest = json.loads((first / "ctgfun-manifest.json").read_text(encoding="utf-8"))
        rows = json.loads((first / first_manifest["chunks"]["movies"][0]).read_text(encoding="utf-8"))
        assert rows[0]["addedAt"] == "" and rows[0]["tmdb"]["id"] == 9
        cache_source = {"complete": True, "stats": {}, "movies": [{"title": "Unmatched Cache", "year": 2025, "directUrl": "https://movie.ctgfun.com/cache.mp4", "tmdb": None, "tmdbCheckedAt": "2026-12-28", "tmdbSearchVersion": 3}], "episodes": []}
        cache_out = root / "cache-version"
        build(cache_source, cache_out)
        cache_manifest = json.loads((cache_out / "ctgfun-manifest.json").read_text(encoding="utf-8"))
        cache_rows = json.loads((cache_out / cache_manifest["chunks"]["movies"][0]).read_text(encoding="utf-8"))
        cached_miss = next(x for x in cache_rows if x["title"] == "Unmatched Cache")
        assert cached_miss["tmdb"] is None and cached_miss["tmdbSearchVersion"] == 3
        assert cached_miss["tmdbCheckedAt"] == "2026-12-28"
        build(source, second, root / "history.json")
        second_manifest = json.loads((second / "ctgfun-manifest.json").read_text(encoding="utf-8"))
        rows = json.loads((second / second_manifest["chunks"]["movies"][0]).read_text(encoding="utf-8"))
        assert rows[0]["addedAt"] == ""
        source["movies"].append({"title": "New Movie", "year": 2025, "directUrl": "https://movie.ctgfun.com/b.mp4"})
        third = root / "third"
        build(source, third, root / "history.json")
        third_manifest = json.loads((third / "ctgfun-manifest.json").read_text(encoding="utf-8"))
        rows = json.loads((third / third_manifest["chunks"]["movies"][0]).read_text(encoding="utf-8"))
        assert next(x for x in rows if x["title"] == "New Movie")["addedAt"]
        manifest = json.loads((third / "ctgfun-manifest.json").read_text(encoding="utf-8"))
        assert manifest["moviesWithoutGenre"] == 1, manifest
        assert len(manifest["chunks"]["movies"]) == 1 and manifest["chunks"]["movies"][0].startswith("ctgfun-movies-")
        assert "genreIndex" not in manifest and "genreFiles" not in manifest
        cache_dir = root / "publish-cache"
        built = build_indexes_from_output(third, cache_dir)
        assert built["genreIndex"].startswith("ctgfun-home-index-")
        assert built["tvHomeIndex"].startswith("ctgfun-tv-home-index-")
        assert (third / built["genreIndex"]).is_file() and (third / built["tvHomeIndex"]).is_file()
        public_row = json.loads((third / manifest["chunks"]["movies"][0]).read_text(encoding="utf-8"))[0]
        cache_manifest = json.loads((cache_dir / "ctgfun-publish-cache-manifest.json").read_text(encoding="utf-8"))
        private_rows = json.loads((cache_dir / cache_manifest["movieChunks"][0]).read_text(encoding="utf-8"))
        private_row = next(row for row in private_rows if row["title"] == "বাংলা সিনেমা")
        assert "tmdbCheckedAt" not in public_row and "tmdbSearchVersion" not in public_row
        assert private_row.get("tmdbCheckedAt") == "2026-12-29"
        assert private_row.get("tmdbSearchVersion") == 4
        matched = next(x for x in rows if x["title"] == "বাংলা সিনেমা")
        assert matched["tmdb"]["id"] == 9
        assert matched["tmdb"]["genre_ids"] == [28]
        assert matched["tmdb"]["poster_path"] == "/bangla.jpg"
        # A matched movie with no genres must remain in the published movie chunk.
        empty_genre_source = {"complete": True, "stats": {}, "movies": [
            {"title": "Unclassified Match", "year": 2024, "directUrl": "https://movie.ctgfun.com/empty.mp4",
             "tmdb": {"id": 999999, "title": "Unclassified Match", "genre_ids": []}}
        ], "episodes": []}
        empty_out = root / "empty-genres"
        build(empty_genre_source, empty_out)
        empty_manifest = json.loads((empty_out / "ctgfun-manifest.json").read_text(encoding="utf-8"))
        empty_rows = json.loads((empty_out / empty_manifest["chunks"]["movies"][0]).read_text(encoding="utf-8"))
        assert len(empty_rows) == 1 and empty_rows[0]["tmdb"]["id"] == 999999
        assert empty_rows[0]["tmdb"]["genre_ids"] == [] and movie_genre_ids(empty_rows[0]) == []
        assert matched["directUrl"].startswith("https://movie.ctgfun.com/")
        series_source = {"complete": True, "stats": {}, "movies": [], "episodes": [
            {"showTitle": "Dark Hindi", "showYear": 2017, "seasonNumber": 1, "episodeNumber": 1, "fileName": "Dark.S01E01.1080p.mkv", "directUrl": "https://data.ctgfun.com/dark-1080.mkv", "quality": "1080p", "tmdb": {"id": 777, "name": "Dark", "overview": "The full Dark synopsis.", "genre_ids": [18], "genres": ["Drama"]}},
            {"showTitle": "Dark 720p", "showYear": 2017, "seasonNumber": 1, "episodeNumber": 1, "fileName": "Dark.S01E01.720p.mkv", "directUrl": "https://ftp.ctgfun.com/dark-720.mkv", "quality": "720p"},
            {"showTitle": "Dark", "showYear": 2017, "seasonNumber": 1, "episodeNumber": 2, "fileName": "Dark.S01E02.mkv", "directUrl": "https://data.ctgfun.com/dark-2.mkv"},
        ]}
        series_out = root / "series"
        build(series_source, series_out)
        tv_rows = json.loads((series_out / "ctgfun-tvshows.json").read_text(encoding="utf-8"))
        assert len(tv_rows) == 1 and tv_rows[0]["episodeCount"] == 2
        assert tv_rows[0]["title"] == "Dark Hindi", "the source title must remain unchanged"
        assert tv_rows[0]["id"] == hashlib.sha1(("show:" + norm("Dark") + "|2017").encode()).hexdigest()[:16]
        series_manifest = json.loads((series_out / "ctgfun-manifest.json").read_text(encoding="utf-8"))
        episode_chunk = json.loads((series_out / series_manifest["showChunks"][tv_rows[0]["id"]][0]).read_text(encoding="utf-8"))
        grouped = episode_chunk[tv_rows[0]["id"]]
        assert len(grouped) == 2 and len(grouped[0]["sources"]) == 2
        # Simulate enrichment output: synopsis sidecar is public, TV browser index is not.
        overview_name = "ctgfun-tv-overviews-test.json"
        (series_out / overview_name).write_text(json.dumps({"777": "The full Dark synopsis."}), encoding="utf-8")
        series_manifest["tvOverviewChunks"] = [overview_name]
        (series_out / "ctgfun-manifest.json").write_text(json.dumps(series_manifest), encoding="utf-8")
        tv_rows[0]["tmdb"].pop("overview", None)
        (series_out / "ctgfun-tvshows.json").write_text(json.dumps(tv_rows), encoding="utf-8")
        series_cache = root / "series-private-cache"
        build_indexes_from_output(series_out, series_cache)
        final_manifest = json.loads((series_out / "ctgfun-manifest.json").read_text(encoding="utf-8"))
        browser_tv = []
        for filename in final_manifest["tvShowChunks"]:
            browser_tv.extend(json.loads((series_out / filename).read_text(encoding="utf-8")))
        private_manifest = json.loads((series_cache / "ctgfun-publish-cache-manifest.json").read_text(encoding="utf-8"))
        private_tv = []
        for filename in private_manifest["tvShowChunks"]:
            private_tv.extend(json.loads((series_cache / filename).read_text(encoding="utf-8")))
        home_tv = json.loads((series_out / final_manifest["tvHomeIndex"]).read_text(encoding="utf-8"))
        assert "overview" not in browser_tv[0]["tmdb"], "Synopsis leaked into browser TV index"
        assert private_tv[0]["tmdb"]["overview"] == "The full Dark synopsis.", "Private next-publish cache lost synopsis"
        assert "overview" not in json.dumps(home_tv), "Synopsis leaked into TV home index"
    print("CTG Fun preparation self-tests passed.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source", nargs="?")
    parser.add_argument("output", nargs="?")
    parser.add_argument("--first-seen", type=Path)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--build-indexes", action="store_true", help="build content-hashed home indexes and a private publish cache from an existing output directory")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return
    if not args.source or not args.output:
        parser.error("source and output are required")
    if args.build_indexes:
        build_indexes_from_output(Path(args.source), Path(args.output))
        return
    build(json.loads(Path(args.source).read_text(encoding="utf-8")), Path(args.output), args.first_seen)


if __name__ == "__main__":
    main()
