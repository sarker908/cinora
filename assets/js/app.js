const demoTitles = [
  {title:"Dune: Part Two",year:"2024",type:"movie",rating:"8.5",poster:"/1pdfLvkbY9ohJlCjQH2CZjjYVvJ.jpg"},
  {title:"Oppenheimer",year:"2023",type:"movie",rating:"8.1",poster:"/ptpr0kGAckfQkJeJIt8st5dglvd.jpg"},
  {title:"The Batman",year:"2022",type:"movie",rating:"7.7",poster:"/74xTEgt7R36Fpooo50r9T25onhq.jpg"},
  {title:"Interstellar",year:"2014",type:"movie",rating:"8.7",poster:"/gEU2QniE6E77NI6lCU6MxlNBvIx.jpg"},
  {title:"Spider-Man: Across the Spider-Verse",year:"2023",type:"movie",rating:"8.6",poster:"/8Vt6mWEReuy4Of61Lnj5Xj701m8.jpg"},
  {title:"The Last of Us",year:"2023",type:"series",rating:"8.6",poster:"/uKvVjHNqB5VmOrienteQG6n3fWi.jpg"},
  {title:"Breaking Bad",year:"2008",type:"series",rating:"9.5",poster:"/ztkUQFLlC19CCMYHW9o1zWhJRNq.jpg"},
  {title:"Severance",year:"2022",type:"series",rating:"8.7",poster:"/lFf6LLrQjYldcZItzOkGmMMt7b4.jpg"},
  {title:"Poor Things",year:"2023",type:"movie",rating:"7.8",poster:"/kCGlIMHnOm8JPXq3r6pZD5p3Hk.jpg"},
  {title:"The Bear",year:"2022",type:"series",rating:"8.5",poster:"/sHFlbKS3WLqMnp9t2ghADIJFnuQ.jpg"}
];
const imageBase = "https://image.tmdb.org/t/p/w500";
const grid = document.querySelector("#movieGrid");
const searchPanel = document.querySelector("#searchPanel");
const searchInput = document.querySelector("#searchInput");
const searchResults = document.querySelector("#searchResults");
let activeFilter = "all";

function renderTitles(items) {
  if (!grid) return;
  if (!items.length) {
    grid.innerHTML = '<p class="empty-state">No titles match that selection yet.</p>';
    return;
  }
  grid.innerHTML = items.map(item => `
    <article class="movie-card" tabindex="0" role="button" aria-label="View ${item.title}">
      <div class="poster-wrap">
        <img src="${imageBase + item.poster}" alt="${item.title} poster" loading="lazy" onerror="this.style.opacity='.15'">
        <span class="card-type">${item.type === "series" ? "SERIES" : "MOVIE"}</span>
        <div class="poster-overlay"><span class="quick-view">View title ↗</span></div>
      </div>
      <div class="card-info"><h3 class="card-title">${item.title}</h3><div class="card-sub"><span>${item.year} · ${item.type === "series" ? "Series" : "Film"}</span><span class="card-rating">★ ${item.rating}</span></div></div>
    </article>`).join("");
}
function applyFilter() {
  const filtered = activeFilter === "all" ? demoTitles : demoTitles.filter(item => item.type === activeFilter);
  renderTitles(filtered);
}
document.querySelectorAll("[data-filter]").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelectorAll("[data-filter]").forEach(item => item.classList.remove("selected"));
    button.classList.add("selected");
    activeFilter = button.dataset.filter;
    applyFilter();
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
  searchResults.innerHTML = '<span class="search-hint">Start typing to explore the collection.</span>';
});
searchInput?.addEventListener("input", () => {
  const query = searchInput.value.trim().toLowerCase();
  if (!query) {
    searchResults.innerHTML = '<span class="search-hint">Start typing to explore the collection.</span>';
    return;
  }
  const matches = demoTitles.filter(item => item.title.toLowerCase().includes(query)).slice(0, 6);
  searchResults.innerHTML = matches.length
    ? matches.map(item => `<span class="search-result">${item.title} <small>· ${item.year}</small></span>`).join("")
    : '<span class="search-hint">No matching demo titles. Live search will be connected to TMDB in the next stage.</span>';
});
document.querySelector("#menuToggle")?.addEventListener("click", () => {
  document.querySelector(".main-nav")?.classList.toggle("open");
});
document.querySelectorAll(".main-nav a").forEach(link => link.addEventListener("click", () => document.querySelector(".main-nav")?.classList.remove("open")));
document.querySelector("#year").textContent = new Date().getFullYear();
applyFilter();