# Cinemate TMDB Worker

This Worker is retained only for the three TMDB fallback routes still called by the static Cinemate app:

- `GET /api/tmdb/match`
- `GET /api/tmdb/details`
- `GET /api/tmdb/ott`

The app reads movie and TV catalogues, genre metadata, episode indexes and playback URLs directly from the CTG Fun catalogue published to R2. This Worker does not crawl media folders, store playback URLs, serve media files, or access D1/KV.

Required Worker secret: `TMDB_API_READ_ACCESS_TOKEN`.

The old catalog, scan, source playback, subtitle, Google Drive and D1 routes were checked against the repository's app and workflow callers. No callers remain, so those routes have been removed. The existing Cloudflare D1 database and KV namespace are not deleted by this repository cleanup.
