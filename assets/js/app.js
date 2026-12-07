const API_BASE = "https://old-frog-7abbcinehub-streamtape.niloy-sarker78.workers.dev";
const movieGrid = document.querySelector("#movieGrid");
const searchPanel = document.querySelector("#searchPanel");
const searchInput = document.querySelector("#searchInput");
const searchResults = document.querySelector("#searchResults");
const playerModal = document.querySelector("#playerModal");
const playerFrame = document.querySelector("#playerFrame");
const playerTitle = document.querySelector("#playerTitle");
const playerDownload = document.querySelector("#playerDownload");
let doodFiles = [];
let activeFilter = "all";
let searchTerm = "";

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function formatDuration(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function filteredFiles() {
  return doodFiles.filter(file => {
    const matchesFilter = activeFilter !== "series";
    const matchesSearch = !searchTerm || file.title.toLowerCase().includes(searchTerm);
    return matchesFilter && matchesSearch;
  });
}

function renderTitles() {
  if (!movieGrid) return;
  const files = filteredFiles();
  if (!files.length) {
    movieGrid.innerHTML = doodFiles.length
      ? '<p class="empty-state">No movies match your search.</p>'
      : '<p class="empty-state">No DoodStream movies were found in your account yet.</p>';
    return;
  }

  movieGrid.innerHTML = files.map(file => {
    const poster = file.single_img && /^https:\/\//i.test(file.single_img) ? file.single_img : "";
    const duration = formatDuration(file.length);
    return `
      <article class="movie-card dood-card" data-file-code="${escapeHtml(file.file_code)}" tabindex="0" role="button" aria-label="Play ${escapeHtml(file.title)}">
        <div class="poster-wrap">
          ${poster ? `<img src="${escapeHtml(poster)}" alt="${escapeHtml(file.title)} thumbnail" loading="lazy" onerror="this.style.display='none'">` : '<div class="dood-poster-fallback">CINORA</div>'}
          <span class="card-type">MOVIE</span>
          <div class="poster-overlay"><span class="quick-view">▶ Watch now</span></div>
        </div>
        <div class="card-info">
          <h3 class="card-title" title="${escapeHtml(file.title)}">${escapeHtml(file.title)}</h3>
          <div class="card-sub"><span>${duration || "DoodStream"}</span><span class="card-rating">▶ Play</span></div>
        </div>
      </article>`;
  }).join("");
}

async function loadDoodStreamMovies() {
  if (!movieGrid) return;
  movieGrid.innerHTML = '<p class="empty-state">Connecting to your DoodStream library…</p>';
  try {
    const firstResponse = await fetch(`${API_BASE}/api/doodstream/files?page=1&per_page=200`);
    const firstPage = await firstResponse.json();
    if (!firstResponse.ok || !firstPage.ok) throw new Error(firstPage.error || "Could not load DoodStream files.");
    doodFiles = (firstPage.files || []).filter(file => file.canplay === 1);
    renderTitles();

    const totalPages = Math.max(1, Number(firstPage.totalPages) || 1);
    for (let page = 2; page <= totalPages; page += 1) {
      const response = await fetch(`${API_BASE}/api/doodstream/files?page=${page}&per_page=200`);
      const payload = await response.json();
      if (!response.ok || !payload.ok) throw new Error(payload.error || `Could not load DoodStream page ${page}.`);
      doodFiles.push(...(payload.files || []).filter(file => file.canplay === 1));
      renderTitles();
    }
  } catch (error) {
    console.error("Cinora DoodStream catalog error:", error);
    movieGrid.innerHTML = '<p class="empty-state">Your DoodStream library could not be loaded. Please refresh and try again.</p>';
  }
}

async function openPlayer(fileCode) {
  if (!playerModal || !playerFrame) return;
  playerModal.hidden = false;
  playerModal.setAttribute("aria-hidden", "false");
  document.body.classList.add("player-open");
  playerTitle.textContent = "Loading movie…";
  playerFrame.src = "about:blank";
  playerDownload.hidden = true;

  try {
    const response = await fetch(`${API_BASE}/api/doodstream/file?file_code=${encodeURIComponent(fileCode)}`);
    const payload = await response.json();
    if (!response.ok || !payload.ok || !payload.file) throw new Error(payload.error || "Unable to load this movie.");
    const file = payload.file;
    if (!file.embed_url || file.canplay !== 1) throw new Error("This video is not currently playable.");
    playerTitle.textContent = file.title || "Now playing";
    playerFrame.src = file.embed_url;
    if (file.download_url) {
      playerDownload.href = file.download_url;
      playerDownload.hidden = false;
    }
  } catch (error) {
    playerTitle.textContent = error.message || "Playback unavailable";
  }
}

function closePlayer() {
  if (!playerModal) return;
  playerFrame.src = "about:blank";
  playerModal.hidden = true;
  playerModal.setAttribute("aria-hidden", "true");
  document.body.classList.remove("player-open");
}

movieGrid?.addEventListener("click", event => {
  const card = event.target.closest("[data-file-code]");
  if (card) openPlayer(card.dataset.fileCode);
});
movieGrid?.addEventListener("keydown", event => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const card = event.target.closest("[data-file-code]");
  if (card) {
    event.preventDefault();
    openPlayer(card.dataset.fileCode);
  }
});

document.querySelector("#closePlayer")?.addEventListener("click", closePlayer);
playerModal?.addEventListener("click", event => {
  if (event.target === playerModal) closePlayer();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    closePlayer();
    document.querySelector(".main-nav")?.classList.remove("open");
  }
});

document.querySelectorAll("[data-filter]").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelectorAll("[data-filter]").forEach(item => item.classList.remove("selected"));
    button.classList.add("selected");
    activeFilter = button.dataset.filter;
    renderTitles();
  });
});

function openSearch() {
  searchPanel.hidden = false;
  searchInput.focus();
}
document.querySelector("#searchToggle")?.addEventListener("click", openSearch);
document.querySelector("#closeSearch")?.addEventListener("click", () => {
  searchPanel.hidden = true;
  searchInput.value = "";
  searchTerm = "";
  searchResults.innerHTML = '<span class="search-hint">Start typing to explore your library.</span>';
  renderTitles();
});
searchInput?.addEventListener("input", () => {
  searchTerm = searchInput.value.trim().toLowerCase();
  const matches = doodFiles.filter(file => file.title.toLowerCase().includes(searchTerm)).slice(0, 8);
  searchResults.innerHTML = !searchTerm
    ? '<span class="search-hint">Start typing to explore your library.</span>'
    : matches.length
      ? matches.map(file => `<button class="search-result" type="button" data-search-code="${escapeHtml(file.file_code)}">${escapeHtml(file.title)}</button>`).join("")
      : '<span class="search-hint">No matching movies found.</span>';
  renderTitles();
});
searchResults?.addEventListener("click", event => {
  const result = event.target.closest("[data-search-code]");
  if (!result) return;
  searchPanel.hidden = true;
  openPlayer(result.dataset.searchCode);
});
document.querySelector("#menuToggle")?.addEventListener("click", () => {
  document.querySelector(".main-nav")?.classList.toggle("open");
});
document.querySelectorAll(".main-nav a").forEach(link => link.addEventListener("click", () => {
  document.querySelector(".main-nav")?.classList.remove("open");
}));
const year = document.querySelector("#year");
if (year) year.textContent = new Date().getFullYear();

loadDoodStreamMovies();
