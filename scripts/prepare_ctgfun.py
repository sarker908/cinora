#!/usr/bin/env python3
"""Build a chunked CTG Fun catalogue using Cinemate's FS-style loading format."""
import argparse
import hashlib
import json
import re
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path


def norm(value):
    text = unicodedata.normalize("NFKD", str(value or "")).lower()
    chars = []
    for ch in text:
        if 0x0300 <= ord(ch) <= 0x036F and chars and "LATIN" in unicodedata.name(chars[-1], ""):
            continue
        chars.append(ch)
    return "".join(ch for ch in chars if unicodedata.category(ch)[0] in "LMN")


def show_parts(row):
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
    return folder or row.get("showTitle") or "Unknown series", year, int(row.get("seasonNumber") or 1), int(row.get("episodeNumber") or 0)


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
        title, year, season, number = show_parts(row)
        key = norm(title) + "|" + str(year or "")
        show = shows.setdefault(key, {"id": hashlib.sha1(("show:" + key).encode()).hexdigest()[:16], "title": title, "year": year, "episodes": []})
        if row.get("directUrl"):
            show["episodes"].append({"seasonNumber": season, "episodeNumber": number, "episodeTitle": row.get("episodeTitle") or row.get("fileName"), "fileName": row.get("fileName"), "directUrl": row["directUrl"], "sourceHost": row.get("sourceHost"), "extension": row.get("extension"), "quality": row.get("quality")})

    movie_rows = []
    for movie in movies.values():
        seen = set()
        for source in movie["sources"]:
            url = source.get("directUrl")
            if url and url not in seen:
                seen.add(url)
                movie_rows.append({"id": movie["id"], "title": movie["title"], "year": movie["year"], "addedAt": movie["addedAt"], "tmdb": movie.get("tmdb"), "tmdbCheckedAt": source.get("tmdbCheckedAt"), **{k: source.get(k) for k in ("directUrl", "fileName", "sourceHost", "extension", "quality", "sourceDirectory")}})
    movie_rows.sort(key=lambda x: (x["title"].casefold(), x.get("year") or 0, x.get("fileName") or ""))
    movie_chunks = []
    for start in range(0, len(movie_rows), 1000):
        name = f"ctgfun-movies-{start//1000:04d}.json"
        (out / name).write_text(json.dumps(movie_rows[start:start+1000], ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        movie_chunks.append(name)

    show_rows, show_chunks = [], {}
    episode_chunk_size = 100
    show_items = sorted(shows.values(), key=lambda x: x["title"].casefold())
    for start in range(0, len(show_items), episode_chunk_size):
        batch, payload = show_items[start:start+episode_chunk_size], {}
        for show in batch:
            show["episodes"].sort(key=lambda x: (x["seasonNumber"], x["episodeNumber"]))
            payload[show["id"]] = show["episodes"]
            seasons = sorted({int(ep["seasonNumber"]) for ep in show["episodes"]})
            show_rows.append({"id": show["id"], "title": show["title"], "year": show["year"], "episodeCount": len(show["episodes"]), "seasonNumbers": seasons, "episodesLoaded": False, "tmdbId": ""})
        name = f"ctgfun-episodes-{start//episode_chunk_size:04d}.json"
        (out / name).write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        for show in batch:
            show_chunks[show["id"]] = [name]

    (out / "ctgfun-tvshows.json").write_text(json.dumps(show_rows, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    stats = data.get("stats", {})
    manifest = {"schemaVersion": 2, "source": "CTG Fun", "complete": bool(data.get("complete")), "updatedAt": data.get("updatedAt"), "stats": {"movies": len(movies), "movieFiles": len(movie_rows), "shows": len(shows), "episodes": sum(len(x["episodes"]) for x in shows.values()), "scanErrors": len(data.get("scanErrors", [])), "directoriesScanned": stats.get("directoriesScanned", 0), "directoriesRemaining": stats.get("queuedDirectories", 0)}, "chunks": {"movies": movie_chunks}, "tvShows": "ctgfun-tvshows.json", "showChunks": show_chunks}
    (out / "ctgfun-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    if first_seen_path:
        first_seen_path.parent.mkdir(parents=True, exist_ok=True)
        first_seen_path.write_text(json.dumps(history, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(json.dumps(manifest["stats"]))


def self_test():
    assert norm("বাংলা সিনেমা") == "বাংলাসিনেমা"
    assert norm("Amélie") == "amelie"
    assert norm("ภาพยนตร์ไทย") == "ภาพยนตร์ไทย"
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        source = {"complete": False, "stats": {}, "movies": [{"title": "বাংলা সিনেমা", "year": 2024, "directUrl": "https://movie.ctgfun.com/a.mp4", "tmdb": {"id": 9, "title": "বাংলা সিনেমা"}}], "episodes": []}
        first, second = root / "first", root / "second"
        build(source, first, root / "history.json")
        rows = json.loads((first / "ctgfun-movies-0000.json").read_text(encoding="utf-8"))
        assert rows[0]["addedAt"] == "" and rows[0]["tmdb"]["id"] == 9
        build(source, second, root / "history.json")
        rows = json.loads((second / "ctgfun-movies-0000.json").read_text(encoding="utf-8"))
        assert rows[0]["addedAt"] == ""
        source["movies"].append({"title": "New Movie", "year": 2025, "directUrl": "https://movie.ctgfun.com/b.mp4"})
        third = root / "third"
        build(source, third, root / "history.json")
        rows = json.loads((third / "ctgfun-movies-0000.json").read_text(encoding="utf-8"))
        assert next(x for x in rows if x["title"] == "New Movie")["addedAt"]
    print("CTG Fun preparation self-tests passed.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source", nargs="?")
    parser.add_argument("output", nargs="?")
    parser.add_argument("--first-seen", type=Path)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return
    if not args.source or not args.output:
        parser.error("source and output are required")
    build(json.loads(Path(args.source).read_text(encoding="utf-8")), Path(args.output), args.first_seen)


if __name__ == "__main__":
    main()
