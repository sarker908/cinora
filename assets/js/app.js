const API_BASE = "https://old-frog-7abbcinehub-streamtape.niloy-sarker78.workers.dev";
const TMDB_IMAGE = "https://image.tmdb.org/t/p/";
const movieGrid = document.querySelector("#movieGrid");
const libraryCount = document.querySelector("#libraryCount");
const loadMoreButton = document.querySelector("#loadMore");
const searchPanel = document.querySelector("#searchPanel");
const searchInput = document.querySelector("#searchInput");
const searchResults = document.querySelector("#searchResults");
const detailsModal = document.querySelector("#detailsModal");
const detailsBackdrop = document.querySelector("#detailsBackdrop");
const detailsTitle = document.querySelector("#detailsTitle");
const detailsMeta = document.querySelector("#detailsMeta");
const detailsOverview = document.querySelector("#detailsOverview");
const detailsDownload = document.querySelector("#detailsDownload");
const detailsLower = document.querySelector("#detailsLower");
const playerModal = document.querySelector("#playerModal");
const moviePlayer = document.querySelector("#moviePlayer");
const playerTitle = document.querySelector("#playerTitle");
let movies = [];
let searchMovies = [];
let page = 1;
let total = 0;
const limit = 36;
let query = "";
let activeMovieId = null;
let searchTimer = null;
let loading = false;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function movieName(movie) { return movie.tmdb?.title || movie.title || "Untitled"; }
function movieYear(movie) { return movie.tmdb?.release_date?.slice(0,4) || movie.year || ""; }
function posterUrl(movie) { return movie.tmdb?.poster_path ? TMDB_IMAGE + "w500" + movie.tmdb.poster_path : ""; }

function movieCardMarkup(movie) {
  const poster = posterUrl(movie), title = movieName(movie), year = movieYear(movie);
  const rating = movie.tmdb?.vote_average ? '★ ' + Number(movie.tmdb.vote_average).toFixed(1) : (movie.source_count || 0) + ' sources';
  return `<article class="movie-card" data-movie-id="${escapeHtml(movie.id)}" tabindex="0" role="button" aria-label="View details for ${escapeHtml(title)}"><div class="poster-wrap">${poster ? `<img src="${escapeHtml(poster)}" alt="${escapeHtml(title)} poster" loading="lazy">` : '<div class="streamtape-poster-fallback">CINORA</div>'}<span class="card-type">MOVIE</span><div class="poster-overlay"><span class="quick-view">＋ More info</span></div></div><div class="card-info"><h3 class="card-title">${escapeHtml(title)}</h3><div class="card-sub"><span>${escapeHtml(year)}</span><span class="card-rating">${escapeHtml(rating)}</span></div></div></article>`;
}
function renderMovies() {
  if (!movieGrid) return;
  const shelves = document.querySelector('#shelvesContainer');
  if (shelves) shelves.hidden = Boolean(query);
  movieGrid.hidden = !query;
  movieGrid.innerHTML = movies.length ? movies.map(movieCardMarkup).join('') : '<p class="empty-state">No matching titles found.</p>';
  if (libraryCount) libraryCount.textContent = query ? `${total.toLocaleString()} results` : `${total.toLocaleString()} movies`;
  if (loadMoreButton) loadMoreButton.hidden = !query || movies.length >= total;
}
async function loadShelves() {
  const shelves = document.querySelector('#shelvesContainer');
  if (!shelves) return;
  shelves.hidden = false; movieGrid.hidden = true; shelves.innerHTML = '<p class="empty-state">Loading your movie shelves…</p>';
  try {
    const response = await fetch(API_BASE + '/api/catalog/shelves');
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || 'Could not load movie shelves.');
    total = Number(payload.total) || 0;
    if (libraryCount) libraryCount.textContent = total.toLocaleString() + ' movies';
    const rows = (payload.shelves || []).filter(shelf => shelf.files?.length);
    shelves.innerHTML = rows.length ? rows.map(shelf => `<section class="movie-shelf"><div class="shelf-heading"><h3>${escapeHtml(shelf.title)}</h3><span>${shelf.files.length} titles</span></div><div class="shelf-track">${shelf.files.map(movieCardMarkup).join('')}</div></section>`).join('') : '<p class="empty-state">Your movie shelves will appear here as the catalogue fills up.</p>';
  } catch (error) {
    console.error('Cinora shelves error:', error);
    shelves.innerHTML = `<p class="empty-state">Could not load shelves: ${escapeHtml(error.message || error)}</p>`;
  }
}
async function loadCatalog(append=false) {
  if (loading) return;
  loading = true;
  if (!append) {
    page = 1;
    movies = [];
    movieGrid.hidden = false;
    movieGrid.innerHTML = '<p class="empty-state">Loading the movie collection…</p>';
  }
  try {
    const response = await fetch(`${API_BASE}/api/catalog?page=${page}&limit=${limit}${query ? "&q="+encodeURIComponent(query) : ""}`);
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not load the catalogue.");
    total = Number(payload.total) || 0;
    movies = append ? movies.concat(payload.files || []) : (payload.files || []);
    renderMovies();
  } catch (error) {
    console.error("Cinora catalogue error:", error);
    if (!movies.length) movieGrid.innerHTML = `<p class="empty-state">The catalogue could not be loaded: ${escapeHtml(error.message || error)}</p>`;
    if (libraryCount) libraryCount.textContent = "Connection error";
  } finally { loading = false; }
}

async function runSearch(value) {
  query = value.trim();
  if (!query) {
    searchMovies = [];
    searchResults.innerHTML = '<span class="search-hint">Start typing to explore the collection.</span>';
    query = '';
    loadShelves();
    return;
  }
  try {
    const response = await fetch(`${API_BASE}/api/catalog?q=${encodeURIComponent(query)}&page=1&limit=10`);
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Search failed.");
    searchMovies = payload.files || [];
    searchResults.innerHTML = searchMovies.length
      ? searchMovies.map(movie => `<button class="search-result" type="button" data-search-id="${escapeHtml(movie.id)}">${escapeHtml(movieName(movie))} ${movieYear(movie) ? "("+escapeHtml(movieYear(movie))+")" : ""}</button>`).join("")
      : '<span class="search-hint">No matching movies found.</span>';
    movies = searchMovies;
    total = Number(payload.total) || 0;
    renderMovies();
  } catch (error) {
    searchResults.innerHTML = `<span class="search-hint">${escapeHtml(error.message || error)}</span>`;
  }
}

function closePlayer() {
  if (moviePlayer) { moviePlayer.pause(); moviePlayer.removeAttribute("src"); moviePlayer.load(); }
  if (playerModal) playerModal.hidden = true;
  document.body.classList.remove("player-open");
}
function playSource(sourceId, title, fileName) {
  if (!sourceId || !moviePlayer || !playerModal) return;
  closeDetails();
  playerTitle.textContent = title + (fileName ? " · " + fileName : "");
  moviePlayer.src = API_BASE + "/api/catalog/source/" + encodeURIComponent(sourceId);
  playerModal.hidden = false;
  document.body.classList.add("player-open");
  moviePlayer.load();
  const attempt = moviePlayer.play();
  if (attempt && attempt.catch) attempt.catch(error => console.warn("Cinora playback needs a manual play:", error));
}
function closeDetails() {
  detailsModal.hidden = true;
  detailsModal.setAttribute("aria-hidden","true");
  document.body.classList.remove("details-open");
  activeMovieId = null;
}

async function openDetails(id) {
  activeMovieId = id;
  detailsModal.hidden = false;
  detailsModal.setAttribute("aria-hidden","false");
  document.body.classList.add("details-open");
  detailsTitle.textContent = "Loading title…";
  detailsMeta.textContent = "Loading details…";
  detailsOverview.textContent = "";
  detailsLower.innerHTML = '<p class="details-loading">Loading available sources…</p>';
  detailsDownload.hidden = true;
  detailsBackdrop.style.backgroundImage = "none";
  try {
    const response = await fetch(API_BASE + "/api/catalog/" + encodeURIComponent(id));
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not load this title.");
    if (activeMovieId !== id) return;
    const movie = payload.movie;
    const tmdb = movie.tmdb || {};
    const sources = payload.sources || [];
    detailsTitle.textContent = tmdb.title || movie.title;
    detailsMeta.textContent = [tmdb.release_date?.slice(0,4) || movie.year, tmdb.vote_average ? "★ " + Number(tmdb.vote_average).toFixed(1) + " / 10" : "", sources.length + " source links"].filter(Boolean).join("  ·  ");
    detailsOverview.textContent = tmdb.overview || "Choose a source below to play this movie inside Cinora.";
    if (tmdb.backdrop_path) detailsBackdrop.style.backgroundImage = `url("${TMDB_IMAGE}original${tmdb.backdrop_path}")`;
    else if (tmdb.poster_path) detailsBackdrop.style.backgroundImage = `url("${TMDB_IMAGE}w1280${tmdb.poster_path}")`;
    if (sources[0]?.id) {
      detailsDownload.href = "#";
      detailsDownload.dataset.sourceId = sources[0].id;
      detailsDownload.dataset.movieTitle = tmdb.title || movie.title;
      detailsDownload.hidden = false;
      detailsDownload.textContent = "▶ Play movie";
    }
    let extra = "";
    if (tmdb.id) {
      try {
        const detailResponse = await fetch(`${API_BASE}/api/tmdb/details?media_type=movie&id=${encodeURIComponent(tmdb.id)}`);
        const detailPayload = await detailResponse.json();
        const detail = detailPayload.details || {};
        if (activeMovieId !== id) return;
        const cast = detail.credits?.cast?.slice(0,10) || [];
        const crew = detail.credits?.crew || [];
        const director = crew.find(person => person.job === "Director");
        const writers = crew.filter(person => ["Writer","Screenplay","Story"].includes(person.job)).slice(0,3);
        const genres = detail.genres || [];
        const countries = (detail.production_countries || []).map(item => item.name);
        const companies = (detail.production_companies || []).slice(0,3).map(item => item.name);
        const languages = (detail.spoken_languages || []).slice(0,3).map(item => item.english_name || item.name);
        const runtime = detail.runtime ? `${Math.floor(detail.runtime/60)}h ${detail.runtime%60}m` : "";
        const facts = [
          ["Release date", detail.release_date],
          ["Runtime", runtime],
          ["Director", director?.name],
          ["Writer", writers.map(person=>person.name).join(", ")],
          ["Country", countries.join(", ")],
          ["Language", languages.join(", ")],
          ["Status", detail.status],
          ["Production", companies.join(", ")]
        ].filter(([,value])=>value);
        const factMarkup = facts.map(([label,value])=>`<div class="detail-fact"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
        const genreMarkup = genres.length ? `<div class="details-block"><h3>Genres</h3><div class="details-genres">${genres.map(item=>`<span>${escapeHtml(item.name)}</span>`).join("")}</div></div>` : "";
        const castMarkup = cast.length ? `<div class="details-block"><h3>Cast &amp; Characters</h3><div class="cast-row">${cast.map(person=>`<div class="cast-person">${person.profile_path ? `<img src="${TMDB_IMAGE}w185${escapeHtml(person.profile_path)}" alt="${escapeHtml(person.name)}" loading="lazy">` : '<div class="cast-placeholder">?</div>'}<strong>${escapeHtml(person.name)}</strong><span>${escapeHtml(person.character || "")}</span></div>`).join("")}</div></div>` : "";
        const tagline = detail.tagline ? `<p class="details-tagline">${escapeHtml(detail.tagline)}</p>` : "";
        const factsMarkup = factMarkup ? `<div class="details-block"><h3>Movie information</h3><div class="details-facts">${factMarkup}</div></div>` : "";
        extra = `${tagline}${genreMarkup}${factsMarkup}${castMarkup}`;
        if (detail.vote_average) detailsMeta.textContent = [detail.release_date?.slice(0,4) || movie.year, "★ " + Number(detail.vote_average).toFixed(1) + " / 10", runtime, sources.length + " source links"].filter(Boolean).join("  ·  ");
      } catch (error) {
        console.warn("Cinora extended movie details unavailable:", error);
      }
    }
    const sourceMarkup = sources.length ? sources.map((source,index) => {
      const quality = source.quality === "Unknown" ? "Source " + (index+1) : source.quality.toUpperCase();
      return `<button class="version-button source-button" type="button" data-source-id="${escapeHtml(source.id)}" data-file-name="${escapeHtml(source.file_name)}" data-movie-title="${escapeHtml(tmdb.title || movie.title)}"><span>${escapeHtml(quality)}</span><small>${escapeHtml(source.file_name)}</small><b>▶</b></button>`;
    }).join("") : '<p class="details-note">No source links are currently listed for this title.</p>';
    detailsLower.innerHTML = `<div class="details-block"><h3>Available sources <span>(${sources.length})</span></h3><div class="version-list source-list">${sourceMarkup}</div></div>${extra}`;
  } catch (error) {
    if (activeMovieId !== id) return;
    detailsTitle.textContent = "Could not load title";
    detailsMeta.textContent = "";
    detailsOverview.textContent = error.message || "Please try again.";
    detailsLower.innerHTML = "";
  }
}

document.addEventListener("click",event=>{
  const card=event.target.closest("[data-movie-id]");
  if(card) openDetails(card.dataset.movieId);
});
document.addEventListener("keydown",event=>{
  if(event.key!=="Enter" && event.key!==" ") return;
  const card=event.target.closest("[data-movie-id]");
  if(card){event.preventDefault();openDetails(card.dataset.movieId);}
});
document.querySelector("#closeDetails")?.addEventListener("click",closeDetails);
detailsDownload?.addEventListener("click",event=>{
  event.preventDefault();
  if (detailsDownload.dataset.sourceId) playSource(detailsDownload.dataset.sourceId, detailsDownload.dataset.movieTitle);
});
detailsLower?.addEventListener("click",event=>{
  const button=event.target.closest("[data-source-id]");
  if(!button)return;
  playSource(button.dataset.sourceId,button.dataset.movieTitle,button.dataset.fileName);
});
document.querySelector("#closePlayer")?.addEventListener("click",closePlayer);
playerModal?.addEventListener("click",event=>{if(event.target===playerModal)closePlayer();});
moviePlayer?.addEventListener("error",()=>{ const note=document.querySelector("#playerError"); if(note) note.hidden=false; });
moviePlayer?.addEventListener("playing",()=>{ const note=document.querySelector("#playerError"); if(note) note.hidden=true; });
detailsModal?.addEventListener("click",event=>{if(event.target===detailsModal)closeDetails();});
document.addEventListener("keydown",event=>{if(event.key==="Escape"){closePlayer();closeDetails();document.querySelector(".main-nav")?.classList.remove("open");}});
document.querySelector("#searchToggle")?.addEventListener("click",()=>{searchPanel.hidden=false;searchInput.focus();});
document.querySelector("#closeSearch")?.addEventListener("click",()=>{searchPanel.hidden=true;searchInput.value="";query="";searchResults.innerHTML='<span class="search-hint">Start typing to explore the collection.</span>';loadShelves();});
searchInput?.addEventListener("input",()=>{
  window.clearTimeout(searchTimer);
  searchTimer=window.setTimeout(()=>runSearch(searchInput.value),300);
});
searchResults?.addEventListener("click",event=>{
  const result=event.target.closest("[data-search-id]");
  if(!result)return;
  searchPanel.hidden=true;
  openDetails(result.dataset.searchId);
});
loadMoreButton?.addEventListener("click",()=>{page+=1;loadCatalog(true);});
document.querySelector("#menuToggle")?.addEventListener("click",()=>document.querySelector(".main-nav")?.classList.toggle("open"));
document.querySelectorAll(".main-nav a").forEach(link=>link.addEventListener("click",()=>document.querySelector(".main-nav")?.classList.remove("open")));

async function continueDirectorySync() {
  let batches = 0;
  while (batches < 60) {
    try {
      const response = await fetch(`${API_BASE}/api/catalog/sync?limit=12`);
      const payload = await response.json();
      if (response.status === 429) {
        const wait = Math.max(3, Number(payload.retry_after_seconds) || 10);
        await new Promise(resolve => setTimeout(resolve, (wait + 1) * 1000));
        continue;
      }
      if (!response.ok || !payload.ok) {
        console.warn("Cinora directory sync stopped:", payload.error || response.status);
        break;
      }
      batches++;
      const pending = (payload.queue || []).filter(item => item.status === "pending").reduce((sum, item) => sum + Number(item.count || 0), 0);
      const failed = (payload.queue || []).filter(item => item.status === "failed").reduce((sum, item) => sum + Number(item.count || 0), 0);
      if (pending === 0) {
        console.info("Cinora directory sync complete:", payload.totals);
        await loadCatalog(false);
        break;
      }
      if (failed && pending === 0) break;
      await new Promise(resolve => setTimeout(resolve, 11000));
    } catch (error) {
      console.warn("Cinora directory sync paused:", error);
      break;
    }
  }
}

const yearNode=document.querySelector("#year");
if(yearNode)yearNode.textContent=new Date().getFullYear();
loadShelves();
continueDirectorySync();
