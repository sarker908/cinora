#!/usr/bin/env python3
"""Merge the independent CTG Fun series inventory without risking published episodes."""
from __future__ import annotations

import argparse
import json
import re
import unicodedata
from pathlib import Path


def norm(value):
    text = unicodedata.normalize("NFKD", str(value or "")).lower()
    return "".join(ch for ch in text if unicodedata.category(ch)[0] in "LNM" and not unicodedata.combining(ch))


def clean_show_group_title(value):
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    noise = re.compile(
        r"\s*(?:\((?:19|20)\d{2}\)|dual[ -]?audio|multi[ -]?audio|hindi[ -]?dubbed|"
        r"hindi|english|bangla|bengali|tamil|telugu|malayalam|kannada|urdu|korean|japanese|chinese|"
        r"dubbed|subbed|web[ -]?dl|webrip|bluray|dvdrip|brrip|hdrip|hdtv|sdtv|camrip|"
        r"2160p|1080p|720p|480p|4k|10bit|hdr|aac|dts|x264|x265|hevc)\s*$",
        re.IGNORECASE,
    )
    for _ in range(8):
        cleaned = noise.sub("", text).strip(" ._-")
        if not cleaned or cleaned == text:
            break
        text = cleaned
    return text or str(value or "").strip()


def read_json(path, default=None):
    if not path:
        return default
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def previous_episode_rows(index_path, manifest_path, chunks_dir):
    shows = read_json(index_path, [])
    manifest = read_json(manifest_path, {})
    if not isinstance(shows, list) or not isinstance(manifest, dict):
        raise ValueError("Previous CTG TV index or manifest is invalid; refusing to drop episodes.")
    rows = []
    cache = {}
    for show in shows:
        if not isinstance(show, dict):
            continue
        show_id = str(show.get("id") or "")
        for chunk_name in (manifest.get("showChunks") or {}).get(show_id, []):
            if chunk_name not in cache:
                path = Path(chunks_dir) / chunk_name
                if not path.is_file():
                    raise ValueError(f"Previous episode chunk is missing: {chunk_name}")
                payload = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError(f"Previous episode chunk is invalid: {chunk_name}")
                cache[chunk_name] = payload
            episodes = cache[chunk_name].get(show_id, [])
            if not isinstance(episodes, list):
                continue
            for episode in episodes:
                if not isinstance(episode, dict):
                    continue
                sources = episode.get("sources") if isinstance(episode.get("sources"), list) else [episode]
                for source in sources:
                    if not isinstance(source, dict) or not source.get("directUrl"):
                        continue
                    rows.append({
                        "kind": "episode",
                        "showId": show_id,
                        "showTitle": show.get("title") or show.get("name") or "Unknown series",
                        "showYear": show.get("year"),
                        "seasonNumber": episode.get("seasonNumber", 1),
                        "episodeNumber": episode.get("episodeNumber", 0),
                        "episodeTitle": episode.get("episodeTitle"),
                        "fileName": source.get("fileName") or episode.get("fileName"),
                        "directUrl": source["directUrl"],
                        "sourceHost": source.get("sourceHost"),
                        "extension": source.get("extension"),
                        "quality": source.get("quality"),
                        "sourceDirectory": show.get("sourceDirectory", ""),
                    })
    return rows


def previous_movie_rows(directory, manifest_path=None):
    rows = []
    manifest = read_json(manifest_path, {}) if manifest_path else {}
    expected = (manifest.get("chunks") or {}).get("movies") or []
    paths = [Path(directory) / name for name in expected] if expected else sorted(Path(directory).glob("ctgfun-movies-*.json"))
    for path in paths:
        if not path.is_file():
            raise ValueError(f"Previous movie chunk is missing: {path.name}")
        payload = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(payload, list):
            raise ValueError(f"Previous movie chunk is invalid: {path.name}")
        for row in payload:
            if isinstance(row, dict) and row.get("title") and row.get("directUrl"):
                rows.append(dict(row))
    return rows


def movie_key(row):
    return norm(row.get("title") or "Unknown movie"), str(row.get("year") or "")


def episode_key(row):
    title = clean_show_group_title(row.get("showTitle") or row.get("title") or "Unknown series")
    year = row.get("showYear") or row.get("year") or ""
    season = int(row.get("seasonNumber") or 1)
    number = int(row.get("episodeNumber") or 0)
    fallback = norm(Path(str(row.get("fileName") or "")).stem) if number <= 0 else ""
    return norm(title), str(year), season, number, fallback


def merge(movie_path, series_path, previous_movie_dir, previous_index, previous_manifest, previous_chunks, output):
    movies = read_json(movie_path)
    if not isinstance(movies, dict) or not isinstance(movies.get("movies"), list):
        raise ValueError("Movie inventory is missing or invalid; refusing to publish.")
    series = read_json(series_path, None)
    series_present = isinstance(series, dict) and isinstance(series.get("episodes"), list)

    current_movie_rows = movies.get("movies", [])
    old_movie_rows = previous_movie_rows(previous_movie_dir, previous_manifest)
    movie_stats_in = movies.get("stats") or {}
    movie_complete = bool(movies.get("complete") and not movies.get("scanErrors")
                          and not movie_stats_in.get("queuedDirectories", 0))
    if movie_complete and old_movie_rows and not current_movie_rows:
        raise ValueError("Movie scan claims complete but returned zero files; refusing destructive replacement.")
    selected_movies = current_movie_rows if movie_complete else current_movie_rows + old_movie_rows
    movie_groups = {}
    for row in selected_movies:
        if not isinstance(row, dict) or not row.get("directUrl"):
            continue
        bucket = movie_groups.setdefault(movie_key(row), {})
        bucket.setdefault(str(row["directUrl"]), row)
    movie_rows = []
    for key in sorted(movie_groups):
        movie_rows.extend(movie_groups[key].values())

    old_episode_rows = previous_episode_rows(previous_index, previous_manifest, previous_chunks)
    current_episode_rows = series.get("episodes", []) if series_present else []
    series_complete = bool(series_present and series.get("complete") and not series.get("scanErrors")
                           and not (series.get("stats") or {}).get("queuedDirectories", 0))
    if series_complete and old_episode_rows and not current_episode_rows:
        raise ValueError("Series scan claims complete but returned zero episodes; refusing destructive replacement.")

    selected_episodes = current_episode_rows if series_complete else current_episode_rows + old_episode_rows
    episode_groups = {}
    for row in selected_episodes:
        if not isinstance(row, dict) or not row.get("directUrl"):
            continue
        key = episode_key(row)
        bucket = episode_groups.setdefault(key, {})
        bucket.setdefault(str(row["directUrl"]), row)
    episode_rows = []
    for key in sorted(episode_groups):
        episode_rows.extend(episode_groups[key].values())

    merged = dict(movies)
    merged["movies"] = movie_rows
    merged["episodes"] = episode_rows
    merged["complete"] = movie_complete and series_complete
    stats = dict(movie_stats_in)
    stats.update({
        "movieScanComplete": movie_complete,
        "movieInventoryFiles": len(current_movie_rows),
        "preservedPreviousMovieFiles": len(old_movie_rows) if not movie_complete else 0,
        "mergedMovieFiles": len(movie_rows),
        "uniqueMovies": len(movie_groups),
        "seriesScanComplete": series_complete,
        "seriesInventoryPresent": series_present,
        "seriesEpisodeFiles": len(current_episode_rows),
        "preservedPreviousEpisodeFiles": len(old_episode_rows) if not series_complete else 0,
        "mergedEpisodeFiles": len(episode_rows),
        "uniqueSeriesEpisodes": len(episode_groups),
    })
    merged["stats"] = stats
    merged["seriesScanErrors"] = (series.get("scanErrors") or []) if series_present else [{"url": "series-scan", "error": "series inventory artifact unavailable"}]
    Path(output).parent.mkdir(parents=True, exist_ok=True)
    Path(output).write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "movieScanComplete": movie_complete,
        "currentMovieFiles": len(current_movie_rows),
        "preservedPreviousMovieFiles": len(old_movie_rows) if not movie_complete else 0,
        "mergedMovieFiles": len(movie_rows),
        "uniqueMovies": len(movie_groups),
        "seriesInventoryPresent": series_present,
        "seriesScanComplete": series_complete,
        "currentEpisodeFiles": len(current_episode_rows),
        "preservedPreviousEpisodeFiles": len(old_episode_rows) if not series_complete else 0,
        "mergedEpisodeFiles": len(episode_rows),
        "uniqueEpisodes": len(episode_groups),
    }, ensure_ascii=False))




def self_test():
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "chunks").mkdir()
        previous_movies = root / "previous-movies"
        previous_movies.mkdir()
        (previous_movies / "ctgfun-movies-0000.json").write_text(json.dumps([
            {"title": "Old Movie", "year": 2019, "directUrl": "https://data.ctgfun.com/old-movie.mp4", "fileName": "Old.Movie.2019.mp4"}
        ]), encoding="utf-8")
        old_shows = [{"id": "old", "title": "Old Show", "year": 2020}]
        (root / "shows.json").write_text(json.dumps(old_shows), encoding="utf-8")
        (root / "manifest.json").write_text(json.dumps({"chunks": {"movies": ["ctgfun-movies-0000.json"]}, "showChunks": {"old": ["episodes.json"]}}), encoding="utf-8")
        (root / "chunks" / "episodes.json").write_text(json.dumps({"old": [
            {"seasonNumber": 1, "episodeNumber": 1, "fileName": "Old.S01E01.mkv", "directUrl": "https://data.ctgfun.com/old.mkv"}
        ]}), encoding="utf-8")
        movie = {"complete": False, "movies": [
            {"title": "New Movie", "year": 2026, "directUrl": "https://data.ctgfun.com/new-movie.mp4"},
            {"title": "Old Movie", "year": 2019, "directUrl": "https://ftp.ctgfun.com/old-movie-alt.mp4"}
        ], "episodes": [], "scanErrors": [{"url": "x", "error": "timeout"}], "stats": {"queuedDirectories": 2}}
        series_partial = {"complete": False, "episodes": [
            {"showTitle": "Old Show Hindi", "showYear": 2020, "seasonNumber": 1, "episodeNumber": 1, "fileName": "Old.S01E01.1080p.mkv", "directUrl": "https://ftp.ctgfun.com/old-alt.mkv"},
            {"showTitle": "New Show", "seasonNumber": 1, "episodeNumber": 1, "fileName": "New.S01E01.mkv", "directUrl": "https://ftp.ctgfun.com/new.mkv"}
        ], "scanErrors": [{"url": "x", "error": "timeout"}], "stats": {"queuedDirectories": 2}}
        (root / "movie.json").write_text(json.dumps(movie), encoding="utf-8")
        (root / "series.json").write_text(json.dumps(series_partial), encoding="utf-8")
        merge(root / "movie.json", root / "series.json", previous_movies, root / "shows.json", root / "manifest.json", root / "chunks", root / "partial.json")
        partial = json.loads((root / "partial.json").read_text(encoding="utf-8"))
        assert len(partial["movies"]) == 3, partial["movies"]
        assert partial["stats"]["uniqueMovies"] == 2
        assert partial["stats"]["preservedPreviousMovieFiles"] == 1
        assert len(partial["episodes"]) == 3, partial["episodes"]
        retained_title = next(row["showTitle"] for row in partial["episodes"] if row["showTitle"].startswith("Old Show"))
        assert retained_title == "Old Show Hindi", "current original folder titles should take precedence during partial merges"
        series_complete = {"complete": True, "episodes": [
            {"showTitle": "New Show", "seasonNumber": 1, "episodeNumber": 1, "fileName": "New.S01E01.mkv", "directUrl": "https://ftp.ctgfun.com/new.mkv"}
        ], "scanErrors": [], "stats": {"queuedDirectories": 0}}
        (root / "series.json").write_text(json.dumps(series_complete), encoding="utf-8")
        merge(root / "movie.json", root / "series.json", previous_movies, root / "shows.json", root / "manifest.json", root / "chunks", root / "complete.json")
        complete = json.loads((root / "complete.json").read_text(encoding="utf-8"))
        assert len(complete["episodes"]) == 1 and complete["episodes"][0]["showTitle"] == "New Show"
        movie_complete = {"complete": True, "movies": [{"title": "New Movie", "year": 2026, "directUrl": "https://data.ctgfun.com/new-movie.mp4"}], "episodes": [], "scanErrors": [], "stats": {"queuedDirectories": 0}}
        (root / "movie-complete.json").write_text(json.dumps(movie_complete), encoding="utf-8")
        merge(root / "movie-complete.json", root / "series.json", previous_movies, root / "shows.json", root / "manifest.json", root / "chunks", root / "complete-movies.json")
        complete_movies = json.loads((root / "complete-movies.json").read_text(encoding="utf-8"))
        assert len(complete_movies["movies"]) == 1 and complete_movies["movies"][0]["title"] == "New Movie"
        print("CTG Fun movie and series merge self-tests passed.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--movies")
    parser.add_argument("--series")
    parser.add_argument("--previous-movies-dir", default="previous-movies")
    parser.add_argument("--previous-tv-index")
    parser.add_argument("--previous-manifest")
    parser.add_argument("--previous-episodes-dir", default="previous-series")
    parser.add_argument("--output", default="source/ctgfun-combined-inventory.json")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return
    if not args.movies:
        parser.error("--movies is required")
    merge(args.movies, args.series, args.previous_movies_dir, args.previous_tv_index, args.previous_manifest, args.previous_episodes_dir, args.output)


if __name__ == "__main__":
    main()
