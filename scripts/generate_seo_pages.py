#!/usr/bin/env python3
"""Generate crawlable, metadata-rich detail pages for the static Cinemate site."""
from __future__ import annotations

import argparse
import html
import json
import re
import shutil
import sys
import tempfile
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

SITE = "https://cinemate.fun"
IMAGE_BASE = "https://image.tmdb.org/t/p/"
CTG_CATALOGUE_BASE = "https://pub-84b088de470c4dcb92d9283c1963e790.r2.dev"
MOVIE_GENRES = {
    28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy",
    80: "Crime", 99: "Documentary", 18: "Drama", 10751: "Family",
    14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music",
    9648: "Mystery", 10749: "Romance", 878: "Science Fiction",
    10770: "TV Movie", 53: "Thriller", 10752: "War", 37: "Western",
}
TV_GENRES = {
    10759: "Action & Adventure", 16: "Animation", 35: "Comedy",
    80: "Crime", 99: "Documentary", 18: "Drama", 10751: "Family",
    10762: "Kids", 9648: "Mystery", 10763: "News", 10764: "Reality",
    10765: "Sci-Fi & Fantasy", 10766: "Soap", 10767: "Talk",
    10768: "War & Politics", 37: "Western",
}


def esc(value: object) -> str:
    return html.escape(str(value or ""), quote=True)


def safe_id(value: object) -> str | None:
    text = str(value or "")
    return text if text.isdigit() and int(text) > 0 else None


def image_url(path: object, size: str = "w500") -> str:
    value = str(path or "")
    if not value.startswith("/") or ".." in value or "\\" in value:
        return ""
    return IMAGE_BASE + size + value


def year_from(date_value: object, fallback: object = "") -> str:
    match = re.match(r"^(\d{4})", str(date_value or ""))
    return match.group(1) if match else str(fallback or "")


def clean_overview(value: object) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def make_description(title: str, year: str, genres: list[str], rating: object, overview: str) -> str:
    if overview:
        text = overview
    else:
        parts = [f"Explore {title}" + (f" ({year})" if year else "") + " on Cinemate."]
        if genres:
            parts.append("Genres: " + ", ".join(genres[:4]) + ".")
        try:
            score = float(rating)
        except (TypeError, ValueError):
            score = 0
        if score > 0:
            parts.append(f"TMDB rating: {score:.1f}/10.")
        text = " ".join(parts)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > 158:
        clipped = text[:155].rsplit(" ", 1)[0].rstrip(" ,.;:")
        text = (clipped or text[:155].rstrip()) + "..."
    return text


def replace_once(document: str, pattern: str, replacement: str, label: str) -> str:
    result, count = re.subn(pattern, lambda _match: replacement, document, count=1, flags=re.IGNORECASE | re.DOTALL)
    if count != 1:
        raise ValueError(f"Could not safely replace {label}; expected exactly one match, found {count}.")
    return result


def page_schema(kind: str, title: str, description: str, url: str, image: str,
                date_value: str, genres: list[str]) -> str:
    data = {
        "@context": "https://schema.org",
        "@type": "Movie" if kind == "movie" else "TVSeries",
        "name": title,
        "description": description,
        "url": url,
    }
    if image:
        data["image"] = image
    if date_value:
        data["datePublished" if kind == "movie" else "startDate"] = date_value
    if genres:
        data["genre"] = genres
    encoded = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    encoded = encoded.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    return '<script type="application/ld+json">' + encoded + "</script>"


def build_detail_page(template: str, item: dict, kind: str) -> tuple[str, str]:
    tmdb = item["tmdb"]
    identifier = safe_id(tmdb.get("id"))
    if not identifier:
        raise ValueError("Detail page has an invalid TMDB ID.")

    title = str(tmdb.get("title" if kind == "movie" else "name") or item.get("title") or "").strip()
    if not title:
        raise ValueError(f"Detail page {identifier} has no title.")
    date_value = str(tmdb.get("release_date" if kind == "movie" else "first_air_date") or "")
    year = year_from(date_value, item.get("year"))
    try:
        rating_value = float(tmdb.get("vote_average") or 0)
        if not 0 < rating_value <= 10:
            rating_value = 0
    except (TypeError, ValueError):
        rating_value = 0

    if kind == "movie":
        genres = [MOVIE_GENRES[g] for g in tmdb.get("genre_ids", []) if isinstance(g, int) and g in MOVIE_GENRES]
    else:
        genres = [str(g).strip() for g in tmdb.get("genres", []) if str(g).strip()]
        if not genres:
            genres = [TV_GENRES[g] for g in tmdb.get("genre_ids", []) if isinstance(g, int) and g in TV_GENRES]
    genres = list(dict.fromkeys(genres))

    overview = clean_overview(tmdb.get("overview"))
    description = make_description(title, year, genres, rating_value, overview)
    description = ("Movie: " if kind == "movie" else "TV series: ") + description
    if len(description) > 158:
        description = description[:155].rsplit(" ", 1)[0].rstrip(" ,.;:") + "..."
    route = "movie" if kind == "movie" else "tvshows"
    canonical = f"{SITE}/{route}/{identifier}/"
    poster = image_url(tmdb.get("poster_path"))
    backdrop = image_url(tmdb.get("backdrop_path"), "w1280")
    page_title = title + (f" ({year})" if year else "") + (" | Movie | Cinemate" if kind == "movie" else " | TV Series | Cinemate")
    meta_title, meta_description = esc(page_title), esc(description)
    meta_url, meta_image = esc(canonical), esc(poster or backdrop)
    og_type = "video.movie" if kind == "movie" else "video.tv_show"

    document = template
    document = replace_once(document, r"<title>.*?</title>", f"<title>{meta_title}</title>", "page title")
    document = replace_once(document, r'<meta name="description"[^>]*>', f'<meta name="description" content="{meta_description}">', "description")
    document = replace_once(document, r'<link rel="canonical"[^>]*>', f'<link rel="canonical" href="{meta_url}">', "canonical URL")
    document = replace_once(document, r'<meta property="og:type"[^>]*>', f'<meta property="og:type" content="{og_type}">', "Open Graph type")
    document = replace_once(document, r'<meta property="og:title"[^>]*>', f'<meta property="og:title" content="{meta_title}">', "Open Graph title")
    document = replace_once(document, r'<meta property="og:description"[^>]*>', f'<meta property="og:description" content="{meta_description}">', "Open Graph description")
    document = replace_once(document, r'<meta property="og:url"[^>]*>', f'<meta property="og:url" content="{meta_url}">', "Open Graph URL")
    document = replace_once(document, r'<meta name="twitter:card"[^>]*>', '<meta name="twitter:card" content="summary_large_image">', "Twitter card")
    document = replace_once(document, r'<meta name="twitter:title"[^>]*>', f'<meta name="twitter:title" content="{meta_title}">', "Twitter title")
    document = replace_once(document, r'<meta name="twitter:description"[^>]*>', f'<meta name="twitter:description" content="{meta_description}">', "Twitter description")

    extra_head = ""
    if meta_image:
        extra_head += f'<meta property="og:image" content="{meta_image}"><meta name="twitter:image" content="{meta_image}">'
    extra_head += page_schema(kind, title, description, canonical, poster or backdrop, date_value, genres)
    document = replace_once(document, r"</head>", extra_head + "</head>", "social image and structured data")

    eyebrow = "CINEMATE MOVIE COLLECTION" if kind == "movie" else "CINEMATE TV SERIES"
    document = replace_once(document, r'<p class="details-eyebrow" id="detailsEyebrow">.*?</p>', f'<p class="details-eyebrow" id="detailsEyebrow">{eyebrow}</p>', "detail eyebrow")
    document = replace_once(document, r'<h2 id="detailsTitle">.*?</h2>', f'<h2 id="detailsTitle">{esc(title)}</h2>', "visible detail title")

    facts = []
    if year:
        facts.append(year)
    if rating_value:
        facts.append(f"★ {rating_value:.1f}/10")
    if kind == "tv":
        episode_count = int(item.get("episodeCount") or 0)
        season_count = len(item.get("seasonNumbers") or [])
        if episode_count:
            facts.append(f"{episode_count} episodes in Cinemate's catalogue")
        if season_count:
            facts.append(f"{season_count} seasons represented")
    document = replace_once(document, r'<div class="details-meta" id="detailsMeta"></div>', f'<div class="details-meta" id="detailsMeta">{esc(" · ".join(facts))}</div>', "visible detail metadata")

    visible_overview = overview or "No synopsis is available for this title."
    document = replace_once(document, r'<p class="details-overview" id="detailsOverview">.*?</p>', f'<p class="details-overview" id="detailsOverview">{esc(visible_overview)}</p>', "visible overview")
    if backdrop:
        document = replace_once(document, r'<section class="details-hero" id="detailsBackdrop">', f'<section class="details-hero" id="detailsBackdrop" style="background-image:url(&quot;{esc(backdrop)}&quot;)">', "detail backdrop")

    blocks = []
    if poster:
        blocks.append(f'<img src="{esc(poster)}" alt="{esc(title)} poster" loading="eager" style="width:120px;max-width:35%;height:auto;border-radius:8px;float:left;margin:0 18px 12px 0">')
    blocks.append(f'<div class="details-block"><h3>About this {"movie" if kind == "movie" else "TV series"}</h3><p>{esc(visible_overview)}</p>')
    if genres:
        genre_html = "".join(f"<span>{esc(g)}</span>" for g in genres)
        blocks.append(f'<div class="details-genres" aria-label="Genres">{genre_html}</div>')
    if rating_value:
        blocks.append(f'<p><strong>TMDB rating:</strong> {rating_value:.1f}/10</p>')
    cast = [str(name).strip() for name in tmdb.get("cast", []) if str(name).strip()]
    if cast:
        blocks.append('<p><strong>Cast:</strong> ' + esc(", ".join(cast[:8])) + '</p>')
    language = str(tmdb.get("original_language") or "").strip()
    if language:
        blocks.append('<p><strong>Original language:</strong> ' + esc(language.upper()) + '</p>')
    available_languages = [str(value).strip() for value in item.get("languages", []) if str(value).strip()]
    if available_languages:
        blocks.append('<p><strong>Available language:</strong> ' + esc(", ".join(available_languages[:8])) + '</p>')
    qualities = [str(value).strip() for value in item.get("qualities", []) if str(value).strip()]
    if qualities:
        blocks.append('<p><strong>Available quality:</strong> ' + esc(", ".join(qualities[:8])) + '</p>')
    if kind == "tv":
        if item.get("episodeCount"):
            blocks.append(f'<p><strong>Episodes listed in Cinemate:</strong> {int(item["episodeCount"])}</p>')
        if item.get("seasonNumbers"):
            seasons = ", ".join(str(int(n)) for n in item["seasonNumbers"])
            blocks.append(f'<p><strong>Seasons represented:</strong> {esc(seasons)}</p>')
    blocks.append("</div><div style=\"clear:both\"></div>")
    blocks.append('<p class="details-note">More title and library details are available when the Cinemate page finishes loading.</p>')
    lower = '<section class="details-lower" id="detailsLower">' + "".join(blocks) + "</section>"
    document = replace_once(document, r'<section class="details-lower" id="detailsLower">.*?</section>', lower, "crawlable detail content")
    document = replace_once(document, r'<div class="details-modal" id="detailsModal" hidden aria-hidden="true">', '<div class="details-modal" id="detailsModal" aria-hidden="false">', "visible detail modal")
    document = replace_once(document, r"<body>", '<body class="details-open">', "detail page body state")
    return document, canonical


def read_catalogue(root: Path, catalogue_base: str = CTG_CATALOGUE_BASE) -> tuple[list[dict], list[dict]]:
    base = catalogue_base.rstrip("/")
    def read_json(name: str):
        url = base + "/" + urllib.parse.quote(name)
        request = urllib.request.Request(url, headers={"User-Agent": "Cinemate-SEO/1.0"})
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode("utf-8"))

    manifest = read_json("ctgfun-manifest.json")
    if manifest.get("schemaVersion") != 2:
        raise ValueError("The CTG Fun manifest has an unsupported format.")
    if manifest.get("complete") is not True:
        print("::warning::CTG Fun inventory is marked incomplete; generating SEO pages from the currently published chunks.", file=sys.stderr)
    movie_files = manifest.get("chunks", {}).get("movies")
    tv_files = manifest.get("tvShowChunks") or ([manifest.get("tvShows")] if manifest.get("tvShows") else [])
    if not isinstance(movie_files, list) or not isinstance(tv_files, list) or not tv_files or not all(isinstance(name, str) for name in tv_files):
        raise ValueError("The CTG Fun manifest is missing movie chunks or TV index shards.")

    movies_by_id: dict[str, dict] = {}
    for filename in movie_files:
        rows = read_json(filename)
        if not isinstance(rows, list):
            raise ValueError(f"Movie chunk is not a JSON list: {filename}")
        for row in rows:
            tmdb = row.get("tmdb") if isinstance(row, dict) else None
            identifier = safe_id(tmdb.get("id")) if isinstance(tmdb, dict) else None
            if not identifier or not str(tmdb.get("title") or row.get("title") or "").strip():
                continue
            existing = movies_by_id.get(identifier)
            score = sum(bool(tmdb.get(k)) for k in ("overview", "poster_path", "backdrop_path", "genre_ids", "vote_average"))
            old_score = sum(bool(existing["tmdb"].get(k)) for k in ("overview", "poster_path", "backdrop_path", "genre_ids", "vote_average")) if existing else -1
            if existing is None or score > old_score:
                movies_by_id[identifier] = {"title": row.get("title", ""), "year": row.get("year", ""), "tmdb": tmdb, "qualities": [], "languages": []}
            record = movies_by_id[identifier]
            for field, keys in (("qualities", ("quality",)), ("languages", ("language", "audioLanguage", "audio_language"))):
                value = next((str(row.get(key) or "").strip() for key in keys if str(row.get(key) or "").strip()), "")
                if value and value not in record[field]:
                    record[field].append(value)

    tv_rows = []
    for filename in tv_files:
        shard_rows = read_json(filename)
        if not isinstance(shard_rows, list):
            raise ValueError(f"CTG Fun TV show shard is not a JSON list: {filename}")
        tv_rows.extend(shard_rows)
    # Synopses are deliberately stored outside the browser-facing TV index.
    overview_by_tmdb_id = {}
    for filename in manifest.get("tvOverviewChunks", []):
        chunk = read_json(filename)
        if not isinstance(chunk, dict):
            raise ValueError(f"TV overview chunk is not an object: {filename}")
        overview_by_tmdb_id.update({str(key): str(value) for key, value in chunk.items() if str(value).strip()})
    show_tmdb_ids = {
        str(row.get("id")): safe_id((row.get("tmdb") or {}).get("id"))
        for row in tv_rows if isinstance(row, dict) and isinstance(row.get("tmdb"), dict)
    }
    shows_by_id: dict[str, dict] = {}
    for row in tv_rows:
        tmdb = row.get("tmdb") if isinstance(row, dict) else None
        identifier = safe_id(tmdb.get("id")) if isinstance(tmdb, dict) else None
        if not identifier or not str(tmdb.get("name") or row.get("title") or "").strip():
            continue
        tmdb = dict(tmdb)
        if overview_by_tmdb_id.get(identifier):
            tmdb["overview"] = overview_by_tmdb_id[identifier]
        candidate = {"title": row.get("title", ""), "year": row.get("year", ""), "tmdb": tmdb,
                     "episodeCount": row.get("episodeCount", 0), "seasonNumbers": row.get("seasonNumbers", [])}
        existing = shows_by_id.get(identifier)
        score = sum(bool(tmdb.get(k)) for k in ("overview", "poster_path", "backdrop_path", "genres", "vote_average"))
        old_score = sum(bool(existing["tmdb"].get(k)) for k in ("overview", "poster_path", "backdrop_path", "genres", "vote_average")) if existing else -1
        if existing is None or score > old_score:
            shows_by_id[identifier] = candidate
    # Read the shared episode chunks once to collect only source language/quality labels.
    show_chunks = manifest.get("showChunks", {})
    episode_files = sorted({name for names in show_chunks.values() for name in names})
    for filename in episode_files:
        payload = read_json(filename)
        if not isinstance(payload, dict):
            raise ValueError(f"TV episode chunk is not an object: {filename}")
        for show_id, episodes in payload.items():
            show = shows_by_id.get(show_tmdb_ids.get(str(show_id)) or "")
            if not show or not isinstance(episodes, list):
                continue
            for episode in episodes:
                sources = episode.get("sources") if isinstance(episode, dict) else []
                for source in (sources if isinstance(sources, list) else [episode]):
                    if not isinstance(source, dict):
                        continue
                    for field, keys in (("qualities", ("quality",)), ("languages", ("language", "audioLanguage", "audio_language"))):
                        value = next((str(source.get(key) or "").strip() for key in keys if str(source.get(key) or "").strip()), "")
                        if value and value not in show.setdefault(field, []):
                            show[field].append(value)
    return list(movies_by_id.values()), list(shows_by_id.values())

def slugify(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.casefold()).strip("-") or "other"


def write_sitemap(root: Path, urls: list[str]) -> int:
    for stale in root.glob("sitemap-*.xml"):
        stale.unlink()
    unique = sorted(set(urls))
    if not unique:
        raise ValueError("Refusing to publish an empty sitemap.")
    ns = "http://www.sitemaps.org/schemas/sitemap/0.9"
    ET.register_namespace("", ns)
    pending = [unique[i:i + 45000] for i in range(0, len(unique), 45000)]
    chunks = []
    while pending:
        chunk = pending.pop(0)
        root_node = ET.Element(f"{{{ns}}}urlset")
        for url in chunk:
            node = ET.SubElement(root_node, f"{{{ns}}}url")
            ET.SubElement(node, f"{{{ns}}}loc").text = url
        payload = ET.tostring(root_node, encoding="utf-8", xml_declaration=True) + b"\n"
        if len(payload) > 49_000_000 and len(chunk) > 1:
            middle = len(chunk) // 2
            pending.insert(0, chunk[middle:])
            pending.insert(0, chunk[:middle])
            continue
        if len(payload) > 49_000_000:
            raise ValueError("A single sitemap URL exceeds the 49 MB shard safety limit.")
        chunks.append((chunk, payload))
    names = []
    for number, (_chunk, payload) in enumerate(chunks, 1):
        name = "sitemap.xml" if len(chunks) == 1 else f"sitemap-{number:04d}.xml"
        (root / name).write_bytes(payload)
        names.append(name)
    if len(chunks) > 1:
        index = ET.Element(f"{{{ns}}}sitemapindex")
        for name in names:
            node = ET.SubElement(index, f"{{{ns}}}sitemap")
            ET.SubElement(node, f"{{{ns}}}loc").text = SITE + "/" + name
        (root / "sitemap.xml").write_bytes(ET.tostring(index, encoding="utf-8", xml_declaration=True) + b"\n")
    return len(unique)


def listing_page(title: str, description: str, canonical: str, links: list[tuple[str, str]]) -> str:
    rows = "".join(f'<li><a href="{esc(url)}">{esc(label)}</a></li>' for label, url in links)
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>{esc(title)}</title>
<meta name="description" content="{esc(description)}"><link rel="canonical" href="{esc(canonical)}">
<meta name="robots" content="index,follow"><meta property="og:type" content="website">
<meta property="og:site_name" content="Cinemate"><meta property="og:title" content="{esc(title)}">
<meta property="og:description" content="{esc(description)}"><meta property="og:url" content="{esc(canonical)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="{esc(title)}">
<meta name="twitter:description" content="{esc(description)}"><link rel="stylesheet" href="/assets/css/styles.css">
</head><body><header class="site-header"><a class="brand" href="/home/">cinemate</a>
<nav class="main-nav"><a href="/home/">Home</a><a href="/movie/">Movies</a><a href="/tvshows/">TV Shows</a></nav></header>
<main class="content-section"><p class="section-kicker">CINEMATE COLLECTION</p><h1>{esc(title)}</h1>
<p>{esc(description)}</p><ul class="seo-link-list">{rows}</ul></main>
<footer class="site-footer"><a href="/home/">Cinemate</a><p>Every story, closer.</p></footer></body></html>"""


def generate(root: Path, catalogue_base: str = CTG_CATALOGUE_BASE) -> dict:
    template = (root / "index.html").read_text(encoding="utf-8")
    movies, shows = read_catalogue(root, catalogue_base)
    for generated_dir in ("home", "movie", "tvshows", "genre"):
        shutil.rmtree(root / generated_dir, ignore_errors=True)
    image = next((image_url((item.get("tmdb") or {}).get("backdrop_path") or (item.get("tmdb") or {}).get("poster_path"), "w1280") for item in movies + shows if image_url((item.get("tmdb") or {}).get("backdrop_path") or (item.get("tmdb") or {}).get("poster_path"), "w1280")), "")
    if image:
        if re.search(r'<meta property="og:image"[^>]*>', template, re.I):
            template = replace_once(template, r'<meta property="og:image"[^>]*>', f'<meta property="og:image" content="{esc(image)}">', "home Open Graph image")
        else:
            template = replace_once(template, r"</head>", f'<meta property="og:image" content="{esc(image)}"></head>', "home Open Graph image")
        if re.search(r'<meta name="twitter:image"[^>]*>', template, re.I):
            template = replace_once(template, r'<meta name="twitter:image"[^>]*>', f'<meta name="twitter:image" content="{esc(image)}">', "home Twitter image")
        else:
            template = replace_once(template, r"</head>", f'<meta name="twitter:image" content="{esc(image)}"></head>', "home Twitter image")
        template = re.sub(r'<meta name="twitter:card"[^>]*>', '<meta name="twitter:card" content="summary_large_image">', template, count=1, flags=re.I)
        (root / "index.html").write_text(template, encoding="utf-8")

    urls = [SITE + "/", SITE + "/home/", SITE + "/movie/", SITE + "/tvshows/"]
    movie_links, show_links = [], []
    genres = {"movie": {}, "tv": {}}
    counts = {"movies": 0, "tvShows": 0, "movieGenres": 0, "tvGenres": 0}
    for kind, records, route in (("movie", movies, "movie"), ("tv", shows, "tvshows")):
        for item in records:
            tmdb = item["tmdb"]
            identifier = safe_id(tmdb.get("id"))
            if not identifier:
                continue
            page, canonical = build_detail_page(template, item, kind)
            destination = root / route / identifier / "index.html"
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(page, encoding="utf-8")
            urls.append(canonical)
            title = str(tmdb.get("title" if kind == "movie" else "name") or item.get("title") or "").strip()
            date = tmdb.get("release_date" if kind == "movie" else "first_air_date")
            year = year_from(date, item.get("year"))
            label = title + (f" ({year})" if year else "")
            link = (label, canonical)
            if kind == "movie":
                movie_links.append(link)
                names = [MOVIE_GENRES[g] for g in tmdb.get("genre_ids", []) if isinstance(g, int) and g in MOVIE_GENRES]
                counts["movies"] += 1
            else:
                show_links.append(link)
                names = [str(g).strip() for g in tmdb.get("genres", []) if str(g).strip()]
                if not names:
                    names = [TV_GENRES[g] for g in tmdb.get("genre_ids", []) if isinstance(g, int) and g in TV_GENRES]
                counts["tvShows"] += 1
            for name in set(names):
                genres[kind].setdefault(name, []).append(link)

    def save(path: str, title: str, description: str, links: list[tuple[str, str]]):
        canonical = SITE + path
        target = root / path.strip("/") / "index.html"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(listing_page(title, description, canonical, links), encoding="utf-8")
        urls.append(canonical)

    movie_genre_links = [(name + " Movies", SITE + "/genre/movie/" + slugify(name) + "/") for name in sorted(genres["movie"])]
    tv_genre_links = [(name + " TV Shows", SITE + "/genre/tv/" + slugify(name) + "/") for name in sorted(genres["tv"])]
    home_links = [("Movies", SITE + "/movie/"), ("TV Shows", SITE + "/tvshows/")] + movie_genre_links + tv_genre_links + movie_links[:100] + show_links[:100]
    save("/home/", "Cinemate | Movies and TV Shows", "Browse movie and TV show collections, genres and title pages on Cinemate.", home_links)
    save("/movie/", "Movies | Cinemate", "Browse movies available in the Cinemate collection.", movie_genre_links + movie_links)
    save("/tvshows/", "TV Shows | Cinemate", "Browse TV shows available in the Cinemate collection.", tv_genre_links + show_links)
    for kind, groups in genres.items():
        for name, links in sorted(groups.items()):
            slug = slugify(name)
            path = f"/genre/{kind}/{slug}/"
            label = "Movies" if kind == "movie" else "TV Shows"
            save(path, f"{name} {label} | Cinemate", f"Browse {name} {label.lower()} in the Cinemate collection.", links)
            counts["movieGenres" if kind == "movie" else "tvGenres"] += 1

    if not counts["movies"] and not counts["tvShows"]:
        raise ValueError("No detail pages were generated; refusing to publish an empty SEO sitemap.")
    total = write_sitemap(root, urls)
    parsed = ET.parse(root / "sitemap.xml").getroot()
    ns = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
    if parsed.tag.endswith("urlset"):
        locations = [node.text for node in parsed.findall(f".//{ns}loc")]
        if len(locations) != total or len(locations) > 45000:
            raise ValueError("Generated sitemap failed URL count validation.")
    else:
        locations = [node.text for node in parsed.findall(f".//{ns}loc")]
        if not locations:
            raise ValueError("Generated sitemap index is empty.")
        for child_url in locations:
            child = ET.parse(root / child_url.rsplit("/", 1)[-1]).getroot()
            if len(child.findall(f".//{ns}url")) > 45000:
                raise ValueError("A child sitemap exceeds 45,000 URLs.")
    for route in ("home", "movie", "tvshows"):
        if not (root / route / "index.html").is_file():
            raise ValueError(f"Missing generated section page: {route}")
    return {**counts, "sitemapUrls": total}


def self_test() -> None:
    template = """<!doctype html><html><head><title>Home</title><meta name="description" content="home"><link rel="canonical" href="https://cinemate.fun/"><meta property="og:type" content="website"><meta property="og:title" content="home"><meta property="og:description" content="home"><meta property="og:url" content="https://cinemate.fun/"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="home"><meta name="twitter:description" content="home"></head><body><main></main><div class="details-modal" id="detailsModal" hidden aria-hidden="true"><section class="details-hero" id="detailsBackdrop"><p class="details-eyebrow" id="detailsEyebrow">CINEMATE</p><h2 id="detailsTitle">Loading</h2><div class="details-meta" id="detailsMeta"></div><p class="details-overview" id="detailsOverview">Loading</p></section><section class="details-lower" id="detailsLower"><p>Loading</p></section></div></body></html>"""
    sample = {"title": "Test Movie", "year": 2020, "tmdb": {"id": 123, "title": "Test Movie", "release_date": "2020-01-02", "overview": "A test synopsis.", "poster_path": "/test.jpg", "vote_average": 7.5, "genre_ids": [28], "cast": ["Test Actor"], "original_language": "en"}}
    page, url = build_detail_page(template, sample, "movie")
    assert url == "https://cinemate.fun/movie/123/"
    assert "<title>Test Movie (2020) | Movie | Cinemate</title>" in page
    assert 'name="description"' in page and "A test synopsis." in page
    assert 'rel="canonical" href="https://cinemate.fun/movie/123/"' in page
    assert '"@type":"Movie"' in page and "Action" in page and "Test Actor" in page and "Original language" in page
    assert 'id="detailsModal" aria-hidden="false"' in page and 'class="details-open"' in page
    tv = {"title": "Test Series", "year": 2021, "episodeCount": 8, "seasonNumbers": [1], "tmdb": {"id": 456, "name": "Test Series", "first_air_date": "2021-01-01", "genres": ["Drama"], "vote_average": 8.1}}
    tv_page, tv_url = build_detail_page(template, tv, "tv")
    assert tv_url == "https://cinemate.fun/tvshows/456/" and '"@type":"TVSeries"' in tv_page

    # read_catalogue must rejoin the separately published synopsis chunks for SEO only.
    import io
    from unittest.mock import patch
    fixture = {
        "ctgfun-manifest.json": {"schemaVersion": 2, "complete": True, "chunks": {"movies": []},
                                 "tvShows": "tv-a.json", "tvShowChunks": ["tv-a.json", "tv-b.json"],
                                 "tvOverviewChunks": ["tv-overviews.json"],
                                 "showChunks": {"source-show": ["episodes.json"]}},
        "tv-a.json": [{"id": "source-show", "title": "Test Series", "year": 2021,
                       "episodeCount": 1, "seasonNumbers": [1],
                       "tmdb": {"id": 456, "name": "Test Series", "genre_ids": [18], "genres": ["Drama"]}}],
        "tv-b.json": [{"id": "unmatched-show", "title": "Unmatched Series", "year": 2020,
                       "episodeCount": 0, "seasonNumbers": [], "tmdb": None}],
        "tv-overviews.json": {"456": "A separately stored full TV synopsis."},
        "episodes.json": {"source-show": [{"sources": [{"quality": "1080p", "language": "English"}]}]},
    }
    def fake_open(request, timeout=30):
        name = urllib.parse.urlparse(request.full_url).path.rsplit("/", 1)[-1]
        return io.BytesIO(json.dumps(fixture[name]).encode("utf-8"))
    with patch("urllib.request.urlopen", side_effect=fake_open):
        _, catalogue_shows = read_catalogue(Path("."), "https://catalogue.test")
    assert catalogue_shows[0]["tmdb"]["overview"] == "A separately stored full TV synopsis."
    assert catalogue_shows[0]["qualities"] == ["1080p"] and catalogue_shows[0]["languages"] == ["English"]
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_sitemap(root, ["https://cinemate.fun/", "https://cinemate.fun/movie/123/"])
        parsed = ET.parse(root / "sitemap.xml").getroot()
        assert len(parsed.findall(".//{*}loc")) == 2
        listing = listing_page("Action Movies | Cinemate", "Browse Action movies.", "https://cinemate.fun/genre/movie/action/", [("Test Movie", "https://cinemate.fun/movie/123/")])
        assert 'href="https://cinemate.fun/movie/123/"' in listing and "<title>Action Movies | Cinemate</title>" in listing
        write_sitemap(root, ["https://cinemate.fun/" + str(i) for i in range(45001)])
        sitemap_index = ET.parse(root / "sitemap.xml").getroot()
        assert sitemap_index.tag.endswith("sitemapindex") and len(sitemap_index.findall(".//{*}sitemap")) == 2
    print("SEO generator self-tests passed.")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true", help="run offline safety checks")
    parser.add_argument("--catalogue-base", default=CTG_CATALOGUE_BASE, help="public CTG Fun R2 base URL")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return 0
    try:
        result = generate(Path("."), args.catalogue_base)
    except Exception as error:
        print(f"SEO page generation failed: {error}", file=sys.stderr)
        return 1
    print("Generated SEO detail pages:", json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
