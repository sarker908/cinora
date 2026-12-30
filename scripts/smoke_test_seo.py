#!/usr/bin/env python3
"""Verify the deployed Cinemate SEO pages and sitemap over HTTP."""
from __future__ import annotations
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

SITE = (sys.argv[1] if len(sys.argv) > 1 else "https://cinemate.fun").rstrip("/")
NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"


def fetch(path: str) -> tuple[str, str]:
    request = urllib.request.Request(SITE + path, headers={"User-Agent": "Cinemate-SEO-Smoke/1.0"})
    with urllib.request.urlopen(request, timeout=30) as response:
        if response.status != 200:
            raise RuntimeError(f"{path}: HTTP {response.status}")
        return response.read().decode("utf-8", "replace"), response.headers.get("Content-Type", "")


def require(pattern: str, html: str, label: str) -> None:
    if not re.search(pattern, html, re.I | re.S):
        raise RuntimeError(f"Missing {label}")


def main() -> int:
    for path in ("/", "/home/", "/movie/", "/tvshows/"):
        body, content_type = fetch(path)
        require(r"<title>[^<]+</title>", body, f"title on {path}")
        require(r'<meta name="description"[^>]+content="[^"]+', body, f"description on {path}")
        require(r'<link rel="canonical"[^>]+href="https://cinemate\.fun/', body, f"canonical on {path}")
        if path == "/":
            require(r'<meta property="og:image"[^>]+content="https?://', body, "home og:image")
            require(r'<meta name="twitter:card"[^>]+summary_large_image', body, "home Twitter large image card")
        if path != "/":
            require(r'<a href="https://cinemate\.fun/(?:movie|tvshows)/\d+/', body, f"crawlable detail links on {path}")
        print(f"HTTP 200 + metadata: {path} ({content_type})")

    sitemap, _ = fetch("/sitemap.xml")
    if len(sitemap.encode("utf-8")) > 50_000_000:
        raise RuntimeError("Root sitemap exceeds 50 MB.")
    root = ET.fromstring(sitemap)
    if root.tag == NS + "sitemapindex":
        child_urls = [node.text for node in root.findall(".//" + NS + "loc") if node.text]
        if not child_urls:
            raise RuntimeError("Sitemap index has no child sitemaps.")
        all_urls = []
        for child_url in child_urls:
            path = child_url.replace(SITE, "")
            payload, _ = fetch(path)
            if len(payload.encode("utf-8")) > 50_000_000:
                raise RuntimeError(f"Sitemap exceeds 50 MB: {path}")
            child = ET.fromstring(payload)
            if child.tag != NS + "urlset":
                raise RuntimeError(f"Invalid child sitemap: {path}")
            rows = child.findall(NS + "url")
            if len(rows) > 50000:
                raise RuntimeError(f"Child sitemap exceeds 50,000 URLs: {path}")
            all_urls.extend(node.text for node in child.findall(".//" + NS + "loc") if node.text)
    elif root.tag == NS + "urlset":
        all_urls = [node.text for node in root.findall(".//" + NS + "loc") if node.text]
        if len(all_urls) > 50000:
            raise RuntimeError("Sitemap exceeds 50,000 URLs.")
    else:
        raise RuntimeError("sitemap.xml is neither urlset nor sitemapindex.")
    if len(all_urls) != len(set(all_urls)):
        raise RuntimeError("Sitemap contains duplicate URLs.")
    for prefix in (SITE + "/movie/", SITE + "/tvshows/"):
        sample = next((url for url in all_urls if url.startswith(prefix)), None)
        if not sample:
            raise RuntimeError(f"No detail URLs found for {prefix}")
        path = sample[len(SITE):]
        body, _ = fetch(path)
        require(r"<title>[^<]+</title>", body, f"detail title on {path}")
        require(r'<meta name="description"[^>]+content="[^"]+', body, f"detail description on {path}")
        require(r'<link rel="canonical"[^>]+href="' + re.escape(sample), body, f"detail canonical on {path}")
        require(r'id="detailsTitle">[^<]+</h', body, f"visible detail title on {path}")
        require(r'id="detailsOverview">[^<]+</p>', body, f"visible overview on {path}")
        print(f"HTTP 200 + detail tags: {path}")
    for prefix in (SITE + "/genre/movie/", SITE + "/genre/tv/"):
        sample = next((url for url in all_urls if url.startswith(prefix)), None)
        if not sample:
            raise RuntimeError(f"No genre URLs found for {prefix}")
        path = sample[len(SITE):]
        body, _ = fetch(path)
        require(r"<title>[^<]+</title>", body, f"genre title on {path}")
        require(r'<a href="https://cinemate\.fun/(?:movie|tvshows)/\d+/', body, f"genre detail links on {path}")
        print(f"HTTP 200 + genre links: {path}")
    print(f"SEO live smoke test passed: {len(all_urls):,} sitemap URLs.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ET.ParseError, RuntimeError, urllib.error.URLError) as error:
        print(f"SEO live smoke test failed: {error}", file=sys.stderr)
        raise SystemExit(1)
