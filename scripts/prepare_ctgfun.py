#!/usr/bin/env python3
"""Build a separate, normalized CTG Fun fallback catalogue. Never modifies FS Plus data."""
import hashlib, json, re, sys
from pathlib import Path
src, dst = map(Path, sys.argv[1:3])
data = json.loads(src.read_text(encoding="utf-8"))
def norm(s): return re.sub(r"[^a-z0-9]+", "", str(s).lower())
def show_parts(row):
    stem = Path(row.get("fileName", "")).stem
    match = re.search(r"(?i)\\bS(\\d{1,2})[ ._-]*E(\\d{1,3})\\b", stem)
    if match:
        prefix = stem[:match.start()].strip(" ._-")
        year_match = re.search(r"\\(((?:19|20)\\d{2})\\)", prefix)
        year = int(year_match.group(1)) if year_match else None
        prefix = re.sub(r"\\s*\\(?((?:19|20)\\d{2})\\)?\\s*$", "", prefix).strip(" ._-")
        if len(prefix) > 1:
            return prefix, year, int(match.group(1)), int(match.group(2))
    folder = str(row.get("sourceDirectory", "")).split("/")[-1]
    year_match = re.search(r"\\(((?:19|20)\\d{2})\\)", folder)
    year = int(year_match.group(1)) if year_match else row.get("showYear")
    folder = re.sub(r"(?i)\\s*(?:season|series)\\s*\\d+.*$", "", folder)
    folder = re.sub(r"\\s*\\(?((?:19|20)\\d{2})\\)?\\s*$", "", folder).strip(" ._-")
    return folder or row.get("showTitle") or "Unknown series", year, int(row.get("seasonNumber") or 1), int(row.get("episodeNumber") or 0)
movies = {}
for row in data.get("movies", []):
    title, year = str(row.get("title") or "").strip(), row.get("year")
    if not title: continue
    key = norm(title) + "|" + str(year or "")
    item = movies.setdefault(key, {"id": hashlib.sha1(key.encode()).hexdigest()[:16], "title": title, "year": year, "sources": []})
    url = row.get("directUrl")
    if url and not any(x["directUrl"] == url for x in item["sources"]):
        item["sources"].append({k: row.get(k) for k in ("directUrl","fileName","sourceHost","extension","quality","sourceDirectory")})
shows = {}
for row in data.get("episodes", []):
    title, year, season, number = show_parts(row)
    key = norm(title) + "|" + str(year or "")
    show = shows.setdefault(key, {"id": hashlib.sha1(("show:" + key).encode()).hexdigest()[:16], "title": title, "year": year, "episodes": []})
    url = row.get("directUrl")
    if url and not any(x["directUrl"] == url for x in show["episodes"]):
        show["episodes"].append({"seasonNumber": season, "episodeNumber": number, "fileName": row.get("fileName"), "directUrl": url, "sourceHost": row.get("sourceHost"), "extension": row.get("extension"), "quality": row.get("quality")})
for show in shows.values(): show["episodes"].sort(key=lambda x: (x["seasonNumber"], x["episodeNumber"]))
stats = data.get("stats", {})
catalog = {"schemaVersion": 1, "source": "CTG Fun temporary fallback", "complete": bool(data.get("complete")), "updatedAt": data.get("updatedAt"),
 "stats": {"movies": len(movies), "movieFiles": sum(len(x["sources"]) for x in movies.values()), "shows": len(shows), "episodes": sum(len(x["episodes"]) for x in shows.values()), "scanErrors": len(data.get("scanErrors", [])), "directoriesScanned": stats.get("directoriesScanned", 0), "directoriesRemaining": stats.get("queuedDirectories", 0)},
 "movies": sorted(movies.values(), key=lambda x: (x["title"].lower(), x["year"] or 0)), "shows": sorted(shows.values(), key=lambda x: x["title"].lower()), "scanErrors": data.get("scanErrors", [])}
dst.parent.mkdir(parents=True, exist_ok=True)
dst.write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
print(json.dumps(catalog["stats"]))
