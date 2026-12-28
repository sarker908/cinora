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


def episode_key(row):
    title = clean_show_group_title(row.get("showTitle") or row.get("title") or "Unknown series")
    year = row.get("showYear") or row.get("year") or ""
    season = int(row.get("seasonNumber") or 1)
    number = int(row.get("episodeNumber") or 0)
    fallback = norm(Path(str(row.get("fileName") or "")).stem) if number <= 0 else ""
    return norm(title), str(year), season, number, fallback


def merge(movie_path, series_path, previous_index, previous_manifest, previous_chunks, output):
    movies = read_json(movie_path)
    if not isinstance(movies, dict) or not isinstance(movies.get("movies"), list):
        raise ValueError("Movie inventory is missing or invalid; refusing to publish.")
    series = read_json(series_path, None)
    series_present = isinstance(series, dict) and isinstance(series.get("episodes"), list)
    previous_rows = previous_episode_rows(previous_index, previous_manifest, previous_chunks)
    current_rows = series.get("episodes", []) if series_present else []
    complete = bool(series_present and series.get("complete") and not series.get("scanErrors")
                    and not (series.get("stats") or {}).get("queuedDirectories", 0))
    if complete and previous_rows and not current_rows:
        raise ValueError("Series scan claims complete but returned zero episodes; refusing destructive replacement.")

    selected = current_rows if complete else previous_rows + current_rows
    grouped = {}
    for row in selected:
        if not isinstance(row, dict) or not row.get("directUrl"):
            continue
        key = episode_key(row)
        bucket = grouped.setdefault(key, {})
        bucket.setdefault(str(row["directUrl"]), row)
    episodes = []
    for key in sorted(grouped):
        episodes.extend(grouped[key].values())

    merged = dict(movies)
    merged["episodes"] = episodes
    movie_complete = bool(movies.get("complete"))
    merged["complete"] = movie_complete and complete
    movie_stats = dict(movies.get("stats") or {})
    movie_stats.update({
        "seriesScanComplete": complete,
        "seriesInventoryPresent": series_present,
        "seriesEpisodeFiles": len(current_rows),
        "preservedPreviousEpisodeFiles": len(previous_rows) if not complete else 0,
        "mergedEpisodeFiles": len(episodes),
        "uniqueSeriesEpisodes": len(grouped),
    })
    merged["stats"] = movie_stats
    merged["seriesScanErrors"] = (series.get("scanErrors") or []) if series_present else [{"url": "series-scan", "error": "series inventory artifact unavailable"}]
    Path(output).parent.mkdir(parents=True, exist_ok=True)
    Path(output).write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"seriesInventoryPresent": series_present, "seriesScanComplete": complete,
                      "currentEpisodeFiles": len(current_rows), "preservedPreviousEpisodeFiles": len(previous_rows) if not complete else 0,
                      "mergedEpisodeFiles": len(episodes), "uniqueEpisodes": len(grouped),
                      "movieFiles": len(merged.get("movies", []))}, ensure_ascii=False))


def self_test():
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "chunks").mkdir()
        old_shows = [{"id": "old", "title": "Old Show", "year": 2020}]
        (root / "shows.json").write_text(json.dumps(old_shows), encoding="utf-8")
        (root / "manifest.json").write_text(json.dumps({"showChunks": {"old": ["episodes.json"]}}), encoding="utf-8")
        (root / "chunks" / "episodes.json").write_text(json.dumps({"old": [
            {"seasonNumber": 1, "episodeNumber": 1, "fileName": "Old.S01E01.mkv", "directUrl": "https://data.ctgfun.com/old.mkv"}
        ]}), encoding="utf-8")
        movie = {"complete": True, "movies": [{"title": "Movie", "directUrl": "https://data.ctgfun.com/movie.mp4"}], "episodes": []}
        series_partial = {"complete": False, "episodes": [
            {"showTitle": "Old Show Hindi", "showYear": 2020, "seasonNumber": 1, "episodeNumber": 1, "fileName": "Old.S01E01.1080p.mkv", "directUrl": "https://ftp.ctgfun.com/old-alt.mkv"},
            {"showTitle": "New Show", "seasonNumber": 1, "episodeNumber": 1, "fileName": "New.S01E01.mkv", "directUrl": "https://ftp.ctgfun.com/new.mkv"}
        ], "scanErrors": [{"url": "x", "error": "timeout"}], "stats": {"queuedDirectories": 2}}
        (root / "movie.json").write_text(json.dumps(movie), encoding="utf-8")
        (root / "series.json").write_text(json.dumps(series_partial), encoding="utf-8")
        merge(root / "movie.json", root / "series.json", root / "shows.json", root / "manifest.json", root / "chunks", root / "partial.json")
        partial = json.loads((root / "partial.json").read_text(encoding="utf-8"))
        assert len(partial["movies"]) == 1
        assert len(partial["episodes"]) == 3, partial["episodes"]
        series_complete = {"complete": True, "episodes": [
            {"showTitle": "New Show", "seasonNumber": 1, "episodeNumber": 1, "fileName": "New.S01E01.mkv", "directUrl": "https://ftp.ctgfun.com/new.mkv"}
        ], "scanErrors": [], "stats": {"queuedDirectories": 0}}
        (root / "series.json").write_text(json.dumps(series_complete), encoding="utf-8")
        merge(root / "movie.json", root / "series.json", root / "shows.json", root / "manifest.json", root / "chunks", root / "complete.json")
        complete = json.loads((root / "complete.json").read_text(encoding="utf-8"))
        assert len(complete["episodes"]) == 1 and complete["episodes"][0]["showTitle"] == "New Show"
        print("CTG Fun series merge self-tests passed.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--movies")
    parser.add_argument("--series")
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
    merge(args.movies, args.series, args.previous_tv_index, args.previous_manifest, args.previous_episodes_dir, args.output)


if __name__ == "__main__":
    main()
