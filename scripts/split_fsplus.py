#!/usr/bin/env python3
"""Split the complete FS Plus catalogue into small static JSON chunks."""
from __future__ import annotations
import argparse, json
from pathlib import Path

TARGET_BYTES = 10 * 1024 * 1024  # 10 MiB maximum per uploaded JSON chunk

def encode(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")

def split_rows(rows, prefix, out_dir):
    files, chunk, size, number = [], [], 2, 1
    for row in rows:
        raw = json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        extra = len(raw) + (1 if chunk else 0)
        if chunk and size + extra > TARGET_BYTES:
            name = f"{prefix}-{number:04d}.json"
            (out_dir / name).write_bytes(encode(chunk))
            files.append(name); number += 1; chunk = []; size = 2
        if len(raw) + 2 > TARGET_BYTES:
            raise ValueError(f"Single catalogue row exceeds chunk limit: {prefix}")
        chunk.append(row); size += extra
    if chunk:
        name = f"{prefix}-{number:04d}.json"
        (out_dir / name).write_bytes(encode(chunk))
        files.append(name)
    return files

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, default=Path("data/fsplus.json"))
    parser.add_argument("--output-dir", type=Path, default=Path("data"))
    args = parser.parse_args()
    data = json.loads(args.input.read_text(encoding="utf-8"))
    if data.get("schemaVersion") != 1 or data.get("complete") is not True:
        raise ValueError("Refusing to split an incomplete or unsupported catalogue.")
    movies, episodes = data.get("movies"), data.get("episodes")
    if not isinstance(movies, list) or not isinstance(episodes, list) or not (movies or episodes):
        raise ValueError("Catalogue arrays are missing or empty.")
    args.output_dir.mkdir(parents=True, exist_ok=True)
    movie_files = split_rows(movies, "fsplus-movies", args.output_dir)
    episode_files = split_rows(episodes, "fsplus-episodes", args.output_dir)
    manifest = {k: v for k, v in data.items() if k not in ("movies", "episodes", "scanErrors")}
    manifest["chunks"] = {"movies": movie_files, "episodes": episode_files}
    manifest["chunkStats"] = {"movieFiles": len(movie_files), "episodeFiles": len(episode_files),
                              "movieRows": len(movies), "episodeRows": len(episodes)}
    manifest_path = args.output_dir / "fsplus-manifest.json"
    manifest_path.write_bytes(encode(manifest))
    # Re-read every chunk and verify the manifest totals before removing the monolith.
    movie_count = sum(len(json.loads((args.output_dir / name).read_text(encoding="utf-8"))) for name in movie_files)
    episode_count = sum(len(json.loads((args.output_dir / name).read_text(encoding="utf-8"))) for name in episode_files)
    if movie_count != len(movies) or episode_count != len(episodes):
        raise RuntimeError("Chunk verification failed; original index preserved.")
    if any((args.output_dir / name).stat().st_size >= 25 * 1024 * 1024 for name in movie_files + episode_files):
        raise RuntimeError("A generated chunk exceeds Cloudflare's 25 MiB asset limit.")
    # Remove obsolete chunks only after the new manifest and every new chunk verify.
    keep = set(movie_files + episode_files)
    for pattern in ("fsplus-movies-*.json", "fsplus-episodes-*.json"):
        for stale in args.output_dir.glob(pattern):
            if stale.name not in keep:
                stale.unlink()
    args.input.unlink()
    print(json.dumps({"manifest": str(manifest_path), "movieChunks": len(movie_files),
                      "episodeChunks": len(episode_files), "movieRows": movie_count,
                      "episodeRows": episode_count}))
if __name__ == "__main__":
    main()
