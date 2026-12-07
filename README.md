# Cinora

A cinematic movie and TV discovery website, built to connect a DoodStream library with TMDB metadata.

## Current stage

The first commit establishes the responsive frontend foundation:

- Responsive landing page and navigation
- Movie and series discovery sections
- Demo title cards and client-side category filters
- Search panel interaction
- Dark, restrained visual system with a muted red accent

The titles currently shown are **design/demo data**. They are not connected to a live catalog or playback yet.

## Planned architecture

- **Frontend:** static HTML, CSS and JavaScript, hosted on Cloudflare Pages
- **Backend:** Cloudflare Workers
- **Database:** Cloudflare D1
- **Video library:** DoodStream API, accessed only from the backend
- **Metadata:** TMDB API, accessed through a backend proxy
- **Automatic catalog sync:** scheduled Worker task, with incremental scanning and safe title matching
- **Future TV support:** series, seasons and episodes from the beginning

## Local preview

Open `index.html` in a browser, or run a local static server from this directory.

## Configuration

No API keys are required for this first frontend stage. When backend integration is added, credentials will be stored as Cloudflare Worker secrets, never in browser JavaScript.

## Project status

Early development. The catalog, TMDB integration, DoodStream sync, playback, and deployment are not implemented yet.