const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range",
  "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified",
  "Access-Control-Max-Age": "86400"
};

const mediaCache = new Map();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors }
  });
}

function validFileId(id) {
  return /^[A-Za-z0-9_-]{5,80}$/.test(id || "");
}

async function streamtape(path, params, env, credentials = true) {
  const url = new URL("https://api.streamtape.com" + path);
  if (credentials) {
    url.searchParams.set("login", env.STREAMTAPE_LOGIN);
    url.searchParams.set("key", env.STREAMTAPE_KEY);
  }
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok || data.status !== 200) {
    return { ok: false, status: data.status || response.status, message: data.msg || "Streamtape API request failed" };
  }
  return { ok: true, result: data.result };
}

async function doodstream(path, params, env) {
  if (!env.DOODSTREAM_API_KEY) throw new Error("DoodStream API key is not configured");
  const url = new URL("https://doodapi.co/api/" + path);
  url.searchParams.set("key", env.DOODSTREAM_API_KEY);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("DoodStream returned an invalid response");
  }
  if (!response.ok || data.status !== 200 || data.msg !== "OK") {
    const error = new Error(data.msg || "DoodStream API request failed");
    error.status = data.status || response.status;
    throw error;
  }
  return data.result;
}


async function doodstreamLibrary(env) {
  const queue = [{ id: "0", path: "" }];
  const visited = new Set();
  const files = [];
  while (queue.length) {
    const folder = queue.shift();
    if (visited.has(folder.id)) continue;
    visited.add(folder.id);
    if (visited.size > 1000) throw new Error("DoodStream folder tree is larger than the current scan limit");
    const result = await doodstream("folder/list", { fld_id: folder.id }, env);
    const folderFiles = Array.isArray(result?.files) ? result.files : [];
    for (const file of folderFiles) {
      const fileCode = file.file_code || "";
      if (!validFileId(fileCode)) continue;
      files.push({
        title: file.title || "Untitled video",
        file_code: fileCode,
        canplay: Number(file.canplay) || 0,
        length: file.length || "",
        uploaded: file.uploaded || "",
        views: file.views || "0",
        public: file.public || "",
        fld_id: file.fld_id || folder.id,
        folder_path: folder.path,
        single_img: file.single_img || ""
      });
    }
    const subfolders = Array.isArray(result?.folders) ? result.folders : [];
    for (const child of subfolders) {
      if (!child.fld_id) continue;
      const childName = child.name || "Folder";
      queue.push({
        id: String(child.fld_id),
        path: folder.path ? folder.path + " / " + childName : childName
      });
    }
    if (queue.length) await new Promise(resolve => setTimeout(resolve, 125));
  }
  return files;
}

async function resolveMedia(id, env) {
  const cached = mediaCache.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached;
  const ticket = await streamtape("/file/dlticket", { file: id }, env);
  if (!ticket.ok) throw new Error(ticket.message);
  const ticketCode = ticket.result?.ticket;
  if (!ticketCode) throw new Error("Streamtape did not return a download ticket");
  const wait = Math.max(0, Math.min(Number(ticket.result?.wait_time) || 0, 20));
  if (wait) await new Promise(resolve => setTimeout(resolve, wait * 1000));
  const download = await streamtape("/file/dl", { file: id, ticket: ticketCode }, env, false);
  if (!download.ok) throw new Error(download.message);
  const mediaUrl = download.result?.url;
  if (!mediaUrl) throw new Error("Streamtape did not return a media URL");
  const media = new URL(mediaUrl);
  const allowedHosts = [
    "tapecontent.net", "streamtape.com", "streamtape.cc", "streamtape.net",
    "streamtape.to", "strtape.tech", "strcloud.in", "strcloud.club",
    "strcloud.link", "shavetape.cash", "streamta.pe", "strtpe.link",
    "streamadblocker.xyz", "strtape.cloud", "tapeadvertisement.com",
    "streamta.site", "streamtape.xyz", "watchadsontape.com"
  ];
  if (media.protocol !== "https:" || !allowedHosts.some(domain => media.hostname === domain || media.hostname.endsWith("." + domain))) {
    throw new Error("Streamtape returned an unsupported media host");
  }
  const result = {
    url: mediaUrl,
    name: download.result?.name || "",
    size: download.result?.size || null,
    expiresAt: Date.now() + 8 * 60 * 1000
  };
  mediaCache.set(id, result);
  if (mediaCache.size > 100) mediaCache.delete(mediaCache.keys().next().value);
  return result;
}

function streamtapeConfigured(env) {
  return Boolean(env.STREAMTAPE_LOGIN && env.STREAMTAPE_KEY);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!["GET", "HEAD"].includes(request.method)) return json({ ok: false, error: "Method not allowed" }, 405);

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/" || path === "/health") {
        return json({
          ok: true,
          service: "CineHub media API",
          doodstreamConfigured: Boolean(env.DOODSTREAM_API_KEY),
          streamtapeConfigured: streamtapeConfigured(env)
        });
      }

      if (path === "/api/doodstream/account") {
        await doodstream("account/info", {}, env);
        return json({ ok: true, provider: "DoodStream", authenticated: true });
      }

      if (path === "/api/doodstream/library") {
        const files = await doodstreamLibrary(env);
        return json({
          ok: true,
          provider: "DoodStream",
          totalFiles: files.length,
          files: files.filter(file => file.canplay === 1)
        });
      }

      if (path === "/api/doodstream/files") {
        const page = Number(url.searchParams.get("page") || "1");
        const perPage = Number(url.searchParams.get("per_page") || "200");
        if (!Number.isInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > 200) {
          return json({ ok: false, error: "page must be positive and per_page must be between 1 and 200" }, 400);
        }
        const result = await doodstream("file/list", {
          page,
          per_page: perPage,
          fld_id: url.searchParams.get("fld_id")
        }, env);
        const files = Array.isArray(result?.files) ? result.files : [];
        return json({
          ok: true,
          provider: "DoodStream",
          page,
          totalPages: Number(result?.total_pages) || 1,
          totalFiles: Number(result?.results_total) || files.length,
          files: files.map(file => ({
            title: file.title || "Untitled video",
            file_code: file.file_code || "",
            canplay: Number(file.canplay) || 0,
            length: file.length || "",
            uploaded: file.uploaded || "",
            views: file.views || "0",
            public: file.public || "",
            fld_id: file.fld_id || "0",
            single_img: file.single_img || ""
          })).filter(file => validFileId(file.file_code))
        });
      }

      if (path === "/api/doodstream/file") {
        const fileCode = url.searchParams.get("file_code") || "";
        if (!validFileId(fileCode)) return json({ ok: false, error: "A valid file_code is required" }, 400);
        const result = await doodstream("file/info", { file_code: fileCode }, env);
        const file = Array.isArray(result) ? result[0] : result;
        if (!file) return json({ ok: false, error: "File not found" }, 404);
        const embedPath = file.protected_embed || "";
        const downloadPath = file.protected_dl || "";
        const makeLink = value => {
          if (!value) return "";
          try { return new URL(value, "https://dood.so").toString(); } catch { return ""; }
        };
        return json({
          ok: true,
          provider: "DoodStream",
          file: {
            file_code: file.filecode || fileCode,
            title: file.title || "",
            canplay: Number(file.canplay) || 0,
            embed_url: makeLink(embedPath),
            download_url: makeLink(downloadPath),
            single_img: file.single_img || "",
            splash_img: file.splash_img || "",
            length: file.length || "",
            size: file.size || ""
          }
        });
      }

      const isStreamtapeRoute =
        path === "/api/account" || path === "/api/files" ||
        path.startsWith("/api/stream/") || path.startsWith("/api/proxy/") ||
        path.startsWith("/api/file/") || path.startsWith("/api/thumbnail/");
      if (isStreamtapeRoute && !streamtapeConfigured(env)) {
        return json({ ok: false, error: "Streamtape credentials are not configured" }, 500);
      }

      if (path === "/api/account") {
        const result = await streamtape("/account/info", {}, env);
        return result.ok ? json({ ok: true, account: result.result }) : json({ ok: false, error: result.message }, 502);
      }

      if (path === "/api/files") {
        const result = await streamtape("/file/listfolder", { folder: url.searchParams.get("folder") }, env);
        return result.ok ? json({ ok: true, ...result.result }) : json({ ok: false, error: result.message }, 502);
      }

      if (path.startsWith("/api/stream/") || path.startsWith("/api/proxy/")) {
        const proxy = path.startsWith("/api/proxy/");
        const id = decodeURIComponent(path.slice(proxy ? 11 : 12));
        if (!validFileId(id)) return json({ ok: false, error: "Invalid file ID" }, 400);
        const media = await resolveMedia(id, env);
        if (!proxy) return json({ ok: true, url: media.url, name: media.name, size: media.size });
        const headers = new Headers();
        const range = request.headers.get("Range");
        if (range) headers.set("Range", range);
        headers.set("Referer", "https://streamtape.com/");
        headers.set("Origin", "https://streamtape.com");
        headers.set("User-Agent", "Mozilla/5.0");
        const upstream = await fetch(media.url, { method: request.method, headers, redirect: "follow" });
        const outputHeaders = new Headers(cors);
        for (const name of ["Accept-Ranges", "Content-Length", "Content-Range", "Content-Type", "ETag", "Last-Modified"]) {
          const value = upstream.headers.get(name);
          if (value) outputHeaders.set(name, value);
        }
        outputHeaders.set("Cache-Control", "no-store");
        if (!upstream.ok && upstream.status !== 206) {
          return json({ ok: false, error: "The Streamtape media host rejected the media request", upstreamStatus: upstream.status }, 502);
        }
        return new Response(request.method === "HEAD" ? null : upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: outputHeaders
        });
      }

      if (path.startsWith("/api/file/")) {
        const id = decodeURIComponent(path.slice(10));
        if (!validFileId(id)) return json({ ok: false, error: "Invalid file ID" }, 400);
        const result = await streamtape("/file/info", { file: id }, env);
        return result.ok ? json({ ok: true, files: result.result }) : json({ ok: false, error: result.message }, 502);
      }

      if (path.startsWith("/api/thumbnail/")) {
        const id = decodeURIComponent(path.slice(15));
        if (!validFileId(id)) return json({ ok: false, error: "Invalid file ID" }, 400);
        const result = await streamtape("/file/getsplash", { file: id }, env);
        return result.ok ? json({ ok: true, thumbnail: result.result }) : json({ ok: false, error: result.message }, 502);
      }

      return json({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      console.error(JSON.stringify({
        event: "media_api_error",
        path,
        message: error instanceof Error ? error.message : String(error)
      }));
      return json({ ok: false, error: error instanceof Error ? error.message : "Unexpected upstream error" }, 502);
    }
  }
};