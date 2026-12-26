#!/usr/bin/env python3
"""Generate crawlable, metadata-rich detail pages for the static Cinemate site."""
from __future__ import annotations

import argparse
import html
import json
import re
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
    route = "movie" if kind == "movie" else "tvshows"
    canonical = f"{SITE}/{route}/{identifier}/"
    poster = image_url(tmdb.get("poster_path"))
    backdrop = image_url(tmdb.get("backdrop_path"), "w1280")
    page_title = title + (f" ({year})" if year else "") + " | Cinemate"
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

    visible_overview = overview or description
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
    tv_file = manifest.get("tvShows")
    if not isinstance(movie_files, list) or not isinstance(tv_file, str):
        raise ValueError("The CTG Fun manifest is missing movie chunks or the TV index.")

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
                movies_by_id[identifier] = {"title": row.get("title", ""), "year": row.get("year", ""), "tmdb": tmdb}

    tv_rows = read_json(tv_file)
    if not isinstance(tv_rows, list):
        raise ValueError("CTG Fun TV show index is not a JSON list.")
    shows_by_id: dict[str, dict] = {}
    for row in tv_rows:
        tmdb = row.get("tmdb") if isinstance(row, dict) else None
        identifier = safe_id(tmdb.get("id")) if isinstance(tmdb, dict) else None
        if not identifier or not str(tmdb.get("name") or row.get("title") or "").strip():
            continue
        candidate = {"title": row.get("title", ""), "year": row.get("year", ""), "tmdb": tmdb,
                     "episodeCount": row.get("episodeCount", 0), "seasonNumbers": row.get("seasonNumbers", [])}
        existing = shows_by_id.get(identifier)
        score = sum(bool(tmdb.get(k)) for k in ("overview", "poster_path", "backdrop_path", "genres", "vote_average"))
        old_score = sum(bool(existing["tmdb"].get(k)) for k in ("overview", "poster_path", "backdrop_path", "genres", "vote_average")) if existing else -1
        if existing is None or score > old_score:
            shows_by_id[identifier] = candidate
    return list(movies_by_id.values()), list(shows_by_id.values())

def write_sitemap(root: Path, urls: list[str]) -> None:
    unique_urls = sorted(set(urls))
    if not unique_urls or len(unique_urls) > 50000:
        raise ValueError(f"Invalid sitemap URL count: {len(unique_urls)}")
    namespace = "http://www.sitemaps.org/schemas/sitemap/0.9"
    ET.register_namespace("", namespace)
    urlset = ET.Element(f"{{{namespace}}}urlset")
    for url in unique_urls:
        entry = ET.SubElement(urlset, f"{{{namespace}}}url")
        ET.SubElement(entry, f"{{{namespace}}}loc").text = url
    payload = ET.tostring(urlset, encoding="utf-8", xml_declaration=True)
    (root / "sitemap.xml").write_bytes(payload + b"\n")


def generate(root: Path, catalogue_base: str = CTG_CATALOGUE_BASE) -> dict:
    template = (root / "index.html").read_text(encoding="utf-8")
    movies, shows = read_catalogue(root, catalogue_base)
    urls = [SITE + "/"]
    counts = {"movies": 0, "tvShows": 0}
    for kind, records, route in (("movie", movies, "movie"), ("tv", shows, "tvshows")):
        for item in records:
            identifier = safe_id(item["tmdb"].get("id"))
            if not identifier:
                continue
            page, canonical = build_detail_page(template, item, kind)
            destination = root / route / identifier / "index.html"
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(page, encoding="utf-8")
            if canonical != f"{SITE}/{route}/{identifier}/":
                raise ValueError(f"Unexpected canonical URL for {route}/{identifier}")
            urls.append(canonical)
            counts["movies" if kind == "movie" else "tvShows"] += 1

    if not counts["movies"] and not counts["tvShows"]:
        raise ValueError("No detail pages were generated; refusing to publish an empty SEO sitemap.")
    write_sitemap(root, urls)
    sitemap = ET.parse(root / "sitemap.xml").getroot()
    found_urls = [node.text for node in sitemap.findall(".//{*}loc")]
    if len(found_urls) != len(set(found_urls)) or len(found_urls) != len(urls):
        raise ValueError("Generated sitemap failed duplicate/count validation.")
    for route, expected in (("movie", counts["movies"]), ("tvshows", counts["tvShows"])):
        if expected:
            sample = next((root / route).glob("*/index.html"), None)
            if sample is None or "<title>" not in sample.read_text(encoding="utf-8"):
                raise ValueError(f"Generated {route} page validation failed.")
    return {"movies": counts["movies"], "tvShows": counts["tvShows"], "sitemapUrls": len(found_urls)}


def self_test() -> None:
    template = """<!doctype html><html><head><title>Home</title><meta name="description" content="home"><link rel="canonical" href="https://cinemate.fun/"><meta property="og:type" content="website"><meta property="og:title" content="home"><meta property="og:description" content="home"><meta property="og:url" content="https://cinemate.fun/"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="home"><meta name="twitter:description" content="home"></head><body><main></main><div class="details-modal" id="detailsModal" hidden aria-hidden="true"><section class="details-hero" id="detailsBackdrop"><p class="details-eyebrow" id="detailsEyebrow">CINEMATE</p><h2 id="detailsTitle">Loading</h2><div class="details-meta" id="detailsMeta"></div><p class="details-overview" id="detailsOverview">Loading</p></section><section class="details-lower" id="detailsLower"><p>Loading</p></section></div></body></html>"""
    sample = {"title": "Test Movie", "year": 2020, "tmdb": {"id": 123, "title": "Test Movie", "release_date": "2020-01-02", "overview": "A test synopsis.", "poster_path": "/test.jpg", "vote_average": 7.5, "genre_ids": [28]}}
    page, url = build_detail_page(template, sample, "movie")
    assert url == "https://cinemate.fun/movie/123/"
    assert "<title>Test Movie (2020) | Cinemate</title>" in page
    assert 'name="description"' in page and "A test synopsis." in page
    assert 'rel="canonical" href="https://cinemate.fun/movie/123/"' in page
    assert '"@type":"Movie"' in page and "Action" in page
    assert 'id="detailsModal" aria-hidden="false"' in page and 'class="details-open"' in page
    tv = {"title": "Test Series", "year": 2021, "episodeCount": 8, "seasonNumbers": [1], "tmdb": {"id": 456, "name": "Test Series", "first_air_date": "2021-01-01", "genres": ["Drama"], "vote_average": 8.1}}
    tv_page, tv_url = build_detail_page(template, tv, "tv")
    assert tv_url == "https://cinemate.fun/tvshows/456/" and '"@type":"TVSeries"' in tv_page
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write_sitemap(root, ["https://cinemate.fun/", "https://cinemate.fun/movie/123/"])
        parsed = ET.parse(root / "sitemap.xml").getroot()
        assert len(parsed.findall(".//{*}loc")) == 2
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
