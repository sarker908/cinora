# Cinemate

Cinemate is a static movie and TV discovery website. The media catalogue and playback links are built from the FS Plus directory index.

## FS Plus media index

- Scanner: `scripts/sync_fsplus.py`
- Generated index: `data/fsplus.json`
- Automation: `.github/workflows/fsplus-sync.yml`
- Runs on GitHub-hosted runners every 12 hours and can also be started manually from **Actions → FS Plus media index → Run workflow**.
- Uses Python's standard library. It reads directory listings only and never downloads video files.
- The scanner publishes a validated partial index after each 50-directory checkpoint, then publishes a final complete index after the full scan succeeds. Existing non-South-Indian entries and curated South Indian hits are retained during a partial rescan, and a failed scan leaves the last published checkpoint available.
- The website checks for index updates every 45 seconds, so new movies and episodes appear while scanning continues. The library count shows a scanning indicator until the scan is complete.
- The scanner aborts on directory errors, empty results, safety limits, invalid output, or an unexpectedly large reduction. It writes through a temporary file and only replaces the previous index after validation.
- The frontend reads the static JSON index. Movie matching uses normalized title and year; TV matching uses show, season, and episode.
- Playback uses the existing HTML5 player and direct FS Plus URLs. Browser support depends on the video container and codec.

## Local scanner checks

```bash
python scripts/sync_fsplus.py --self-test
python scripts/sync_fsplus.py
```

The scan requires network access to `https://fs.plus.net.bd/`. The scanner's output is committed by GitHub Actions only when the generated JSON changes.

## Hosting and legacy backend

The website remains static and can continue to be hosted with GitHub Pages. The existing `worker/` directory and Cloudflare resources are retained for now; they are not used by the new FS Plus scanning or direct-playback path. Do not delete legacy database or Worker resources until any remaining consumers have been checked.


## TV genre enrichment

The TV index is enriched during the FS Plus scan with TMDB genres, posters and ratings. The website keeps the five curated major-OTT shelves at the top, then makes the wider catalogue available in genre shelves below. Unmatched shows remain reachable under **Other Shows**.

To enable scan-time enrichment, add a repository Actions secret named `TMDB_API_READ_ACCESS_TOKEN` using the API Read Access Token from your TMDB account (TMDB Settings → API). The scanner reuses metadata from the previous published TV index for 30 days and only looks up new or stale entries. If the secret is absent, enrichment safely skips and the website retains its existing lazy metadata fallback.

Optional corrections for unmatched folder titles can be added to `scripts/tmdb_tv_overrides.json`, mapping a show ID or exact title to its TMDB TV ID.


## Movie genre enrichment

The FS Plus scan enriches movie records with TMDB titles, posters, ratings and genre IDs before splitting the catalogue into static chunks. The website builds genre shelves from this metadata and keeps unmatched movies in **Other Movies**. Metadata is cached from previously published movie chunks and reused; missing matches are retried after 14 days. The first run can take around 12 minutes and continues across later scans if it reaches its 25-minute lookup deadline. A TMDB outage or missing secret does not block catalogue publishing. Add the repository Actions secret `TMDB_API_READ_ACCESS_TOKEN` to enable scan-time enrichment. Optional corrections can be added to `scripts/tmdb_movie_overrides.json`.
