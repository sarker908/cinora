const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function safeLimit(value, fallback = 24) {
  const number = Number.parseInt(value || "", 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(number, 1), 60);
}

async function tmdbSearch(request, env, url) {
  if (!env.TMDB_API_READ_ACCESS_TOKEN) {
    return json({ error: "TMDB is not configured yet." }, 503);
  }

  const query = (url.searchParams.get("q") || "").trim();
  const requestedType = (url.searchParams.get("type") || "multi").toLowerCase();
  const type = ["movie", "tv", "multi"].includes(requestedType) ? requestedType : "multi";

  if (query.length < 2) return json({ results: [] });

  const endpoint = new URL(`https://api.themoviedb.org/3/search/${type}`);
  endpoint.searchParams.set("query", query);
  endpoint.searchParams.set("include_adult", "false");

  const response = await fetch(endpoint, {
    headers: {
      Authorization: `Bearer ${env.TMDB_API_READ_ACCESS_TOKEN}`,
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    console.error(JSON.stringify({ event: "tmdb_search_failed", status: response.status }));
    return json({ error: "Movie search is temporarily unavailable." }, 502);
  }

  const payload = await response.json();
  return json({
    results: (payload.results || []).slice(0, 10).map(item => ({
      id: item.id,
      type: item.media_type || (type === "tv" ? "tv" : "movie"),
      title: item.title || item.name || "",
      year: (item.release_date || item.first_air_date || "").slice(0, 4),
      overview: item.overview || "",
      poster_path: item.poster_path || null,
      backdrop_path: item.backdrop_path || null,
      vote_average: item.vote_average || 0
    }))
  });
}

async function getCatalog(env, url) {
  if (!env.DB) return json({ error: "Catalog database is not connected." }, 503);

  const requestedType = (url.searchParams.get("type") || "all").toLowerCase();
  const type = ["movie", "tv"].includes(requestedType) ? requestedType : "all";
  const limit = safeLimit(url.searchParams.get("limit"));
  const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0);

  const query = type === "all"
    ? env.DB.prepare(`SELECT id, media_type, title, overview, poster_path, backdrop_path, release_date, vote_average FROM titles WHERE publication_status = 'published' ORDER BY updated_at DESC LIMIT ? OFFSET ?`).bind(limit, offset)
    : env.DB.prepare(`SELECT id, media_type, title, overview, poster_path, backdrop_path, release_date, vote_average FROM titles WHERE publication_status = 'published' AND media_type = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?`).bind(type, limit, offset);

  const result = await query.all();
  return json({ results: result.results || [], limit, offset });
}

async function searchCatalog(env, url) {
  if (!env.DB) return json({ error: "Catalog database is not connected." }, 503);
  const query = (url.searchParams.get("q") || "").trim().slice(0, 80);
  if (query.length < 2) return json({ results: [] });

  const result = await env.DB.prepare(
    `SELECT id, media_type, title, overview, poster_path, release_date, vote_average
     FROM titles
     WHERE publication_status = 'published' AND title LIKE ?
     ORDER BY vote_average DESC LIMIT 12`
  ).bind(`%${query.replace(/[%_\\]/g, "\\$&")}%`).all();

  return json({ results: result.results || [] });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, OPTIONS",
          "access-control-allow-headers": "Content-Type"
        }
      });
    }

    if (request.method !== "GET") {
      return json({ error: "Method not allowed." }, 405);
    }

    try {
      let response;
      if (url.pathname === "/api/health") {
        response = json({
          status: "ok",
          database: Boolean(env.DB),
          tmdbConfigured: Boolean(env.TMDB_API_READ_ACCESS_TOKEN),
          doodstreamConfigured: Boolean(env.DOODSTREAM_API_KEY)
        });
      } else if (url.pathname === "/api/catalog") {
        response = await getCatalog(env, url);
      } else if (url.pathname === "/api/search") {
        response = await searchCatalog(env, url);
      } else if (url.pathname === "/api/tmdb/search") {
        response = await tmdbSearch(request, env, url);
      } else {
        response = json({ error: "Not found." }, 404);
      }

      const headers = new Headers(response.headers);
      headers.set("access-control-allow-origin", "*");
      headers.set("x-content-type-options", "nosniff");
      headers.set("referrer-policy", "strict-origin-when-cross-origin");
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      console.error(JSON.stringify({
        event: "api_request_failed",
        path: url.pathname,
        error: error instanceof Error ? error.message : String(error)
      }));
      return json({ error: "Something went wrong. Please try again." }, 500);
    }
  }
};