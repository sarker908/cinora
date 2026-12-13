# Legacy Cinemate API Worker

This Worker is retained for legacy/backend functionality and is not part of the new FS Plus scanning or direct-playback path.

## FS Plus media catalogue

The active website now loads `data/fsplus.json` from the static site. GitHub Actions runs `scripts/sync_fsplus.py` every 12 hours and updates that file after a successful, validated scan.

The frontend no longer calls this Worker for media catalogue browsing, movie/episode lookup, media scanning, or direct FS Plus playback. The Worker source, D1 database, KV namespace, and secrets are intentionally retained until all remaining uses are verified. Do not remove those resources as part of the scanner migration.

## Legacy implementation

The Worker source and schema remain available for reference and rollback. They may contain older D1-backed catalogue, scheduled scanning, TMDB, and subtitle routes. Those routes are not required by the static FS Plus index integration.
