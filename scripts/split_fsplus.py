#!/usr/bin/env python3
"""Build a lightweight TV index and lazy-loadable episode JSON chunks."""
from __future__ import annotations
import argparse,json,re
from pathlib import Path
TARGET_BYTES=2*1024*1024
def encode(value):return (json.dumps(value,ensure_ascii=False,separators=(",",":"))+"\n").encode("utf-8")
def split_rows(rows,prefix,out):
    files=[];chunk=[];size=2;number=1
    for row in rows:
        raw=json.dumps(row,ensure_ascii=False,separators=(",",":")).encode("utf-8");extra=len(raw)+(1 if chunk else 0)
        if chunk and size+extra>TARGET_BYTES:
            name=f"{prefix}-{number:04d}.json";(out/name).write_bytes(encode(chunk));files.append(name);number+=1;chunk=[];size=2
        if len(raw)+2>TARGET_BYTES:raise ValueError("A single row exceeds 2 MiB.")
        chunk.append(row);size+=extra
    if chunk:
        name=f"{prefix}-{number:04d}.json";(out/name).write_bytes(encode(chunk));files.append(name)
    return files
def main():
    p=argparse.ArgumentParser();p.add_argument("--input",type=Path,default=Path("data/fsplus.json"));p.add_argument("--output-dir",type=Path,default=Path("data"));a=p.parse_args()
    data=json.loads(a.input.read_text(encoding="utf-8"))
    if data.get("schemaVersion")!=1 or data.get("complete") is not True:raise ValueError("Refusing to split incomplete index.")
    movies,episodes=data.get("movies"),data.get("episodes")
    if not isinstance(movies,list) or not isinstance(episodes,list) or not (movies or episodes):raise ValueError("Catalogue arrays missing or empty.")
    out=a.output_dir;out.mkdir(parents=True,exist_ok=True);movie_files=split_rows(movies,"fsplus-movies",out)
    grouped={}
    for ep in episodes:grouped.setdefault(str(ep["showId"]),[]).append(ep)
    shows=[];show_chunks={};chunk_no=1;payload={};payload_size=2
    def flush():
        nonlocal chunk_no,payload,payload_size
        if not payload:return
        name=f"fsplus-episodes-{chunk_no:04d}.json";(out/name).write_bytes(encode(payload))
        for sid in payload:show_chunks.setdefault(sid,[]).append(name)
        chunk_no+=1;payload={};payload_size=2
    for sid,rows in grouped.items():
        rows.sort(key=lambda e:(int(e.get("seasonNumber",0)),int(e.get("episodeNumber",0)),str(e.get("fileName","")).casefold()))
        parts=[];part=[]
        for ep in rows:
            if part and len(encode({sid:part+[ep]}))>TARGET_BYTES:parts.append(part);part=[ep]
            else:part.append(ep)
        if part:parts.append(part)
        for part_rows in parts:
            addition=len(encode({sid:part_rows}))
            if payload and payload_size+addition-2>TARGET_BYTES:flush()
            if addition>TARGET_BYTES:raise ValueError(f"Episode record exceeds 2 MiB for show {sid}.")
            payload[sid]=payload.get(sid,[])+part_rows;payload_size=len(encode(payload))
            if payload_size>=TARGET_BYTES:flush()
        first=rows[0];seasons=sorted({int(e.get("seasonNumber",0)) for e in rows});latest=max((e.get("addedAt","1970-01-01T00:00:00Z") for e in rows),default="")
        tmdb_id=""
        for ep in rows:
            match=re.search(r"\[tmdb-(\d+)\]",str(ep.get("sourceDirectory") or ep.get("directUrl") or ""),re.I)
            if match:tmdb_id=match.group(1);break
        source_dirs=[str(e.get("sourceDirectory") or "") for e in rows]
        is_pakistani=any(re.match(r"(?i)^TV-Series/Pakistani-TV-Series(?:/|$)", value.replace(chr(92),"/")) for value in source_dirs)
        shows.append({"id":sid,"title":first.get("showTitle","Untitled"),"year":first.get("showYear") or "","episodeCount":len(rows),"seasonNumbers":seasons,"addedAt":latest,"tmdbId":tmdb_id,"sourceDirectory":next((value for value in source_dirs if value),"TV-Series"),"excludeFromGenres":is_pakistani})
    flush()  # Keep the source-folder discovery order (top to bottom).
    tv_name="fsplus-tv-shows.json";(out/tv_name).write_bytes(encode(shows))
    manifest={k:v for k,v in data.items() if k not in ("movies","episodes","scanErrors")}
    manifest.update({"schemaVersion":2,"chunks":{"movies":movie_files},"tvShows":tv_name,"showChunks":show_chunks,"chunkStats":{"movieFiles":len(movie_files),"episodeFiles":chunk_no-1,"movieRows":len(movies),"episodeRows":len(episodes),"showRows":len(shows)}})
    verified=0
    for sid,expected in grouped.items():
        actual=[]
        for name in show_chunks.get(sid,[]):actual.extend(json.loads((out/name).read_text(encoding="utf-8")).get(sid,[]))
        if len(actual)!=len(expected):raise RuntimeError(f"Episode verification failed for show {sid}.")
        verified+=len(actual)
    if verified!=len(episodes):raise RuntimeError("Episode total verification failed.")
    episode_files=[f"fsplus-episodes-{n:04d}.json" for n in range(1,chunk_no)]
    if any((out/name).stat().st_size>TARGET_BYTES for name in movie_files+episode_files):raise RuntimeError("Generated JSON asset exceeds 2 MiB.")
    (out/"fsplus-manifest.json").write_bytes(encode(manifest))
    keep=set(movie_files+episode_files+[tv_name,"fsplus-manifest.json"])
    for pattern in ("fsplus-movies-*.json","fsplus-episodes-*.json"):
        for stale in out.glob(pattern):
            if stale.name not in keep:stale.unlink()
    a.input.unlink();print(json.dumps({"movieChunks":len(movie_files),"episodeChunks":len(episode_files),"movieRows":len(movies),"episodeRows":verified,"showRows":len(shows)}))
if __name__=="__main__":main()
