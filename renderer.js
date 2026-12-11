const runAllBtn  = { disabled: false, classList: { add: ()=>{}, remove: ()=>{} }, addEventListener: ()=>{} }; // removed
const generateBtn = document.getElementById("generate-btn");

// ── Theme ─────────────────────────────────────────────────
const THEME_KEY = "iris-theme";

function applyTheme(theme) {
  document.body.classList.toggle("theme-light", theme === "light");
  document.getElementById("theme-icon-sun").classList.toggle("hidden", theme !== "light");
  document.getElementById("theme-icon-moon").classList.toggle("hidden", theme === "light");
}

(function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const preferred = saved || (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  applyTheme(preferred);
})();

document.getElementById("theme-toggle-btn").addEventListener("click", () => {
  const next = document.body.classList.contains("theme-light") ? "dark" : "light";
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
});

// ── Auth ──────────────────────────────────────────────────
const authScreen   = document.getElementById("auth-screen");
const authTabs     = document.querySelectorAll(".auth-tab");

const { clearAuthError } = window.IrisAuth.init(onLoggedIn);

// The sign-in screen shows every message in one box (auth-renderer.js). A
// message that only tells the user what to do next, such as "Verification
// email requested", is not an error, so the box gets the warning color for it.
const AUTH_NOTICES = [/Verification email requested\./, /^Verify your email before continuing\./, /^If an account exists for this email/];
{
  const box = document.getElementById("auth-error");
  const mark = () => box.classList.toggle("notice", AUTH_NOTICES.some(re => re.test(box.textContent)));
  new MutationObserver(mark).observe(box, { childList: true, characterData: true, subtree: true });
  mark();
}

function onLoggedIn(user) {
  authScreen.classList.add("hidden");
  // The app stays inert behind the auth screen until a verified sign-in, so
  // keyboard focus cannot reach its controls (and their IPC calls) before then.
  document.getElementById("app").inert = false;
  document.getElementById("user-badge").textContent = user.email;
  document.getElementById("user-badge").title = user.email;
  autoLoadLastFolder();
}

async function autoLoadLastFolder() {
  // Try to load from the configured output root first
  const outputRoot = await window.api.getOutputRoot();
  if (outputRoot) {
    await loadFromOutputRoot();
    return;
  }
  // Fall back to last folder from DB
  const result = await window.api.getLastFolder();
  if (!result || !result.lastFolder) return;
  if (result.allFolders && result.allFolders.length > 1) {
    showFolderPicker(result.allFolders);
    return;
  }
  await loadFolderFromDb(result.lastFolder);
}

async function loadFolderFromDb(rootDir) {
  const result = await window.api.loadFolderFromDb(rootDir);
  if (!result || result.error || !result.species) return;

  state.rootDir  = result.rootDir;
  state.species  = result.species;
  state.filtered = result.species;
  state.active   = null;

  els.searchInput.disabled = false;
  els.searchInput.value    = "";

  renderSpeciesList();
  showWelcome();
  updateStats();
  runAllBtn.disabled = state.species.length === 0;
  onRootChanged();
}

function showFolderPicker(folders) {
  // Update welcome panel to show folder choices
  const welcome = document.getElementById("welcome");
  welcome.classList.remove("hidden");
  document.getElementById("viewer").classList.add("hidden");

  welcome.innerHTML = `
    <div class="welcome-icon">◈</div>
    <h1>Welcome back</h1>
    <p>Select a previously opened folder or open a new one.</p>
    <div id="folder-list">
      ${folders.map(f => `
        <button class="folder-choice-btn" data-dir="${f.root_dir}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
          </svg>
          <span>${f.root_dir}</span>
          <small>${new Date(f.last_used).toLocaleDateString()}</small>
        </button>
      `).join("")}
    </div>
    <button class="cta-btn" id="welcome-open-btn" style="margin-top:8px">Open new folder</button>
  `;

  welcome.querySelectorAll(".folder-choice-btn").forEach(btn => {
    btn.addEventListener("click", () => loadFolderFromDb(btn.dataset.dir));
  });
  document.getElementById("welcome-open-btn").addEventListener("click", () => document.getElementById("settings-btn").click());
}

// The main process refuses sign-out while a pipeline runs. GBIF imports and
// the image copy before a transcription run are renderer-side work that would
// otherwise finish under the next account, so they block sign-out here too.
function signOutBlocker() {
  if (GbifPage.isBusy()) return "Finish or cancel the GBIF import before signing out.";
  if (createSpeciesBtn.disabled || addImagesBtn.disabled) return "Stop the running pipeline before signing out.";
  return null;
}

// Drops what the previous account left on screen, in closed dialogs and in
// rewritten panels, so the next account starts from a clean window.
function clearAccountView() {
  els.welcome.innerHTML = WELCOME_HTML; // showFolderPicker rewrites it with the account's folders
  document.getElementById("welcome-open-btn").addEventListener("click", () => document.getElementById("settings-btn").click());
  els.speciesTitle.textContent = "";
  els.speciesMeta.textContent  = "";
  els.sectionNav.innerHTML     = "";
  els.summaryBody.innerHTML    = "";
  if (leafletMap) { leafletMap.remove(); leafletMap = null; }
  document.getElementById("map-legend").innerHTML = "";
  document.getElementById("map-panel").style.display = "none";
  closeSettings();
  apiKeyInput.value = "";
  document.getElementById("output-root-input").value = "";
  closeNewSpeciesModal();
  selectedImages = [];
  closeDeleteModal();
  closeLangPicker();
  pendingSpecies = null;
  closeLightbox();
  sourcePreview.classList.add("hidden");
  pipelinePanel.classList.add("hidden");
  window.api.offPipelineEvent();
  closeVoucherPanel();
  GbifPage.reset();
  ReferencesPage.reset();
}

document.getElementById("logout-btn").addEventListener("click", async () => {
  const blocked = signOutBlocker();
  if (blocked) { alert(blocked); return; }
  const result = await window.api.logout();
  if (result.error) { alert(result.error); return; }
  state.rootDir = null; state.species = []; state.filtered = [];
  state.active = null; state.summaryText = null; state.summaryData = null;
  state.picsMap = {}; state.specimens = [];
  els.searchInput.disabled = true;
  els.searchInput.value    = "";
  runAllBtn.disabled       = true;
  newSpeciesBtn.disabled   = true;
  clearAccountView();
  renderSpeciesList();
  updateStats();
  showWelcome();
  showTab("species");
  if (GbifPage.isMounted()) GbifPage.refresh();
  document.getElementById("app").inert = true;
  authScreen.classList.remove("hidden");
  document.getElementById("user-badge").textContent = "";
  document.getElementById("user-badge").title = "";
  ["login-username", "login-password", "reg-username", "reg-password", "reg-confirm"].forEach(id => {
    document.getElementById(id).value = "";
  });
  document.getElementById("verification-email").textContent = "";
  clearAuthError();
  authTabs[0].click();
});

// auth-current answers { error } while another auth request is in flight (for
// example after a reload during sign-in). Retry until that request settles: it
// either establishes the session or fails, and the retry then gets the user or null.
function restoreSession() {
  window.api.currentUser().then(user => {
    if (user && user.error) { setTimeout(restoreSession, 500); return; }
    // Skip if a sign-in through the auth form already completed meanwhile.
    if (user && !authScreen.classList.contains("hidden")) onLoggedIn(user);
  });
}
restoreSession();

// ── State ────────────────────────────────────────────────
let state = {
  rootDir: null,
  species: [],
  filtered: [],
  active: null,
  summaryText: null,
  summaryData: null,
  picsMap: {},
  specimens: [],
};

// Section accent colours (cycling)
const SECTION_COLORS = [
  "#6db86d", "#68b4b0", "#c4a84a",
  "#b06868", "#8068b0", "#b08068",
];

// ── Element refs ─────────────────────────────────────────
const $ = (id) => document.getElementById(id);

const els = {
  openFolderBtn:  $("open-folder-btn"),
  welcomeOpenBtn: $("welcome-open-btn"),
  searchInput:    $("search-input"),
  speciesList:    $("species-list"),
  speciesStats:   $("species-stats"),
  statsCount:     $("stats-count"),
  statsAssessed:  $("stats-assessed"),
  emptyState:     $("empty-state"),
  welcome:        $("welcome"),
  viewer:         $("viewer"),
  speciesTitle:   $("species-title"),
  speciesMeta:    $("species-meta"),
  sectionNav:     $("section-nav"),
  summaryBody:    $("summary-body"),
};

// Wire the static welcome "Open Settings" button
if (els.welcomeOpenBtn) {
  els.welcomeOpenBtn.addEventListener("click", () => document.getElementById("settings-btn").click());
}
const WELCOME_HTML = els.welcome.innerHTML; // restored on sign-out

// ── Folder management ────────────────────────────────────
const reloadBtn     = { disabled: false, addEventListener: ()=>{} }; // removed
const langModal      = document.getElementById("lang-modal");
const langBackdrop   = document.getElementById("lang-backdrop");
const langClose      = document.getElementById("lang-close");
const langGrid       = document.getElementById("lang-grid");
const langConfirmBtn = document.getElementById("lang-confirm-btn");

// ── Language picker setup ─────────────────────────────────
const LANGUAGES = [
  { code: "en", label: "English",    flag: "🇬🇧" },
  { code: "es", label: "Spanish",    flag: "🇪🇸" },
  { code: "fr", label: "French",     flag: "🇫🇷" },
  { code: "ar", label: "Arabic",     flag: "🇸🇦" },
  { code: "pt", label: "Portuguese", flag: "🇵🇹" },
  { code: "de", label: "German",     flag: "🇩🇪" },
  { code: "it", label: "Italian",    flag: "🇮🇹" },
  { code: "zh", label: "Chinese",    flag: "🇨🇳" },
  { code: "nl", label: "Dutch",      flag: "🇳🇱" },
  { code: "ru", label: "Russian",    flag: "🇷🇺" },
];

let selectedLang   = "English";
let pendingSpecies = null;

LANGUAGES.forEach(lang => {
  const btn = document.createElement("button");
  btn.className = "lang-btn" + (lang.label === "English" ? " selected" : "");
  btn.dataset.lang = lang.label;
  btn.innerHTML = `<span class="lang-flag">${lang.flag}</span>${lang.label}`;
  btn.addEventListener("click", () => {
    langGrid.querySelectorAll(".lang-btn").forEach(b => b.classList.remove("selected"));
    btn.classList.add("selected");
    selectedLang = lang.label;
  });
  langGrid.appendChild(btn);
});

function openLangPicker(speciesName) {
  pendingSpecies = speciesName;
  langModal.classList.remove("hidden");
}

function closeLangPicker() {
  langModal.classList.add("hidden");
}

langBackdrop.addEventListener("click", closeLangPicker);
langClose.addEventListener("click", closeLangPicker);
langConfirmBtn.addEventListener("click", () => {
  closeLangPicker();
  runPipeline(pendingSpecies, selectedLang);
});
const newSpeciesBtn = document.getElementById("new-species-btn");

async function openFolder() {
  await loadFromOutputRoot();
}

async function loadFromOutputRoot() {
  const result = await window.api.loadOutputRoot();
  if (!result || result.error) {
    if (result && result.error) alert(result.error);
    return;
  }
  applyFolderResult(result);
}

function applyFolderResult(result) {
  state.rootDir     = result.rootDir;
  state.species     = result.species;
  state.filtered    = result.species;
  state.active      = null;
  state.summaryText = null;

  els.searchInput.disabled = false;
  els.searchInput.value    = "";

  renderSpeciesList();
  showWelcome();
  updateStats();
  runAllBtn.disabled    = state.species.length === 0;
  reloadBtn.disabled    = false;
  newSpeciesBtn.disabled= false;
  onRootChanged();
}

reloadBtn.addEventListener("click", loadFromOutputRoot);

// ── Search / filter ──────────────────────────────────────
els.searchInput.addEventListener("input", () => {
  const q = els.searchInput.value.toLowerCase().trim();
  state.filtered = q
    ? state.species.filter((s) => s.name.toLowerCase().includes(q))
    : state.species;
  renderSpeciesList();
});

// ── Render species list ──────────────────────────────────
function renderSpeciesList() {
  // Remove all items except empty-state placeholder
  const items = els.speciesList.querySelectorAll(".species-item");
  items.forEach((el) => el.remove());

  if (state.filtered.length === 0) {
    els.emptyState.classList.remove("hidden");
    els.emptyState.querySelector("p").textContent =
      state.species.length === 0
        ? "Open your IRIS output folder to browse species summaries."
        : "No species match your search.";
    return;
  }

  els.emptyState.classList.add("hidden");

  state.filtered.forEach((sp) => {
    const li = document.createElement("li");
    li.className = "species-item" + (state.active === sp.name ? " active" : "");
    li.dataset.name = sp.name;

    const dot = document.createElement("div");
    dot.className = "species-dot" + (sp.hasSummary ? " has-summary" : "");

    const nameBlock = document.createElement("div");
    nameBlock.className = "species-name-block";

    const nameLine = document.createElement("div");
    nameLine.className = "species-name";
    nameLine.textContent = sp.displayName;

    const countLine = document.createElement("div");
    countLine.className = "species-count";
    // "records": transcribed specimen labels, or text pages in OCR mode.
    countLine.textContent = sp.specimenCount
      ? `${sp.specimenCount} record${sp.specimenCount !== 1 ? "s" : ""}`
      : "no records — upload images first";

    nameBlock.appendChild(nameLine);
    nameBlock.appendChild(countLine);

    li.appendChild(dot);
    li.appendChild(nameBlock);

    if (!sp.hasSummary) {
      const tag = document.createElement("span");
      tag.className = "no-summary-tag";
      tag.textContent = "No summary";
      li.appendChild(tag);
    }

    // Delete button
    const delBtn = document.createElement("button");
    delBtn.className = "species-delete-btn";
    delBtn.title = "Delete species";
    delBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4h6v2"/></svg>`;
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openDeleteModal(sp);
    });
    li.appendChild(delBtn);

    li.addEventListener("click", () => selectSpecies(sp));
    els.speciesList.appendChild(li);
  });
}

// ── Update stats bar ─────────────────────────────────────
function updateStats() {
  const total = state.species.length;
  const assessed = state.species.filter((s) => s.hasSummary).length;

  els.speciesStats.classList.toggle("hidden", total === 0);
  els.statsCount.textContent = `${total} species`;
  els.statsAssessed.textContent = `${assessed} assessed`;
}

// ── Select a species ─────────────────────────────────────
// How the species' images are transcribed (Add Images uses it), for its header.
const MODE_LABEL = { gemini: "Herbarium specimen (Gemini)", ocr: "Textbook / document (OCR)" };

async function selectSpecies(sp) {
  state.active = sp.name;

  // Update list highlight
  els.speciesList.querySelectorAll(".species-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.name === sp.name);
  });

  // Show viewer
  els.welcome.classList.add("hidden");
  els.viewer.classList.remove("hidden");

  els.speciesTitle.textContent = sp.displayName;
  els.speciesMeta.textContent = sp.specimenCount
    ? `${sp.specimenCount} record${sp.specimenCount !== 1 ? "s" : ""} · ${sp.hasSummary ? "Assessment summary available" : "No summary generated yet"}`
    : sp.hasSummary
    ? "Assessment summary available"
    : "No summary generated yet";
  const metaRoot = state.rootDir;
  const modeShown = speciesModeOf(metaRoot, sp.name).then((mode) => {
    const label = mode && ` · ${MODE_LABEL[mode]}`;
    if (label && state.active === sp.name && state.rootDir === metaRoot && !els.speciesMeta.textContent.includes(label)) {
      els.speciesMeta.textContent += label;
    }
    return mode;
  });

  // Clear previous content
  els.sectionNav.innerHTML = "";
  els.summaryBody.innerHTML = "";

  if (!sp.hasSummary) {
    // Still load specimens for the map, and count the images not transcribed
    // yet in the species' mode.
    const rootDir = metaRoot;
    const [specimens, mode] = await Promise.all([
      window.api.readSpecimens(rootDir, sp.name).catch(() => []),
      modeShown,
    ]);
    // In OCR mode the Gemini count also takes in the images OCR found no text
    // in: they are no longer pending for OCR, but Gemini may still read them.
    const [pending, forGemini] = await Promise.all([
      window.api.pendingImages(rootDir, sp.name, { mode }).catch(() => 0),
      mode === "ocr" ? window.api.pendingImages(rootDir, sp.name, { mode: "gemini" }).catch(() => 0) : 0,
    ]);
    // Another species (or folder) was opened while these loaded.
    if (state.active !== sp.name || state.rootDir !== rootDir) return;
    const toRead = Number.isInteger(pending) && pending > 0 ? pending : 0;
    const noText = Number.isInteger(forGemini) ? Math.max(0, forGemini - toRead) : 0;
    const hasPending = toRead > 0 || noText > 0;
    // The button of the species' mode is the primary one; with only no-text
    // images left, Gemini is the only button, and it leaves the species' mode
    // as it is: the box offered no choice.
    const primary = toRead ? (mode || "gemini") : "gemini";
    const runBtn = (m, label) =>
      `<button class="${m === primary ? "cta-btn" : "btn ghost"}" data-mode="${m}" title="${toRead ? "Also used for images added to this species later" : "Only these images; the species keeps reading new images with OCR"}">${label}</button>`;
    renderMap(specimens);
    els.summaryBody.innerHTML = `
      <div class="no-summary-msg">
        <div class="icon">📄</div>
        <p>No <code>red_list_summary_rd.json</code> found for <em>${sp.displayName}</em>.</p>
        <p style="font-size:12px; margin-top:6px;">Run the assessment pipeline to generate a summary.</p>
        ${toRead ? `
        <p><strong>${toRead} image${toRead !== 1 ? "s" : ""}</strong> not transcribed yet.</p>` : ""}
        ${noText ? `
        <p>OCR found no text in <strong>${noText} image${noText !== 1 ? "s" : ""}</strong>; Gemini may still read ${noText !== 1 ? "them" : "it"}.</p>` : ""}
        ${hasPending ? `
        <div class="pending-actions">
          ${runBtn("gemini", "Transcribe labels (Gemini)")}
          ${toRead ? runBtn("ocr", "Transcribe text (OCR, offline)") : ""}
        </div>` : ""}
        ${toRead ? `
        <p class="field-hint">Gemini reads herbarium labels into fields. OCR reads plain printed text such as textbook pages.</p>` : ""}
      </div>`;
    els.summaryBody.querySelectorAll(".pending-actions [data-mode]").forEach(btn =>
      btn.addEventListener("click", () => transcribePending(rootDir, sp.name, btn.dataset.mode, { keepMode: !toRead })));
    return;
  }

  // Show loading
  els.summaryBody.innerHTML = `<div class="loading-state"><div class="spinner"></div> Loading summary…</div>`;

  let summary;
  try {
    [summary, state.picsMap, state.specimens] = await Promise.all([
      window.api.readSummary(state.rootDir, sp.name),
      window.api.resolvePics(state.rootDir, sp.name),
      window.api.readSpecimens(state.rootDir, sp.name),
      modeShown, // in the header before "Generated …"
    ]);
  } catch (err) {
    els.summaryBody.innerHTML = `<div class="no-summary-msg"><div class="icon">⚠️</div><p>IPC error: ${err.message}</p></div>`;
    return;
  }

  if (summary && summary.error) {
    els.summaryBody.innerHTML = `<div class="no-summary-msg"><div class="icon">⚠️</div><p>Could not read file: ${summary.error}</p></div>`;
    return;
  }

  if (!summary) {
    els.summaryBody.innerHTML = `<div class="no-summary-msg"><div class="icon">⚠️</div><p>Could not read summary file.</p></div>`;
    return;
  }

  state.summaryData = summary;
  // Build plain text for copy button
  state.summaryText = summary._legacy ? summary.raw
    : Object.entries(summary.sections || {})
        .map(([k, v]) => `${k.replace(/_/g, " ").toUpperCase()}\n\n${v}`)
        .join("\n\n---\n\n");

  renderMap(state.specimens);
  renderSummary(summary);
}

// ── Map ───────────────────────────────────────────────────
let leafletMap = null;

// Colour palette for collection decades — from cool (old) to warm (recent)
const DECADE_PALETTE = [
  { decade: null,  color: "#7a7a9a", label: "Unknown date" },
  { decade: 1800,  color: "#5a6fa8", label: "1800s" },
  { decade: 1900,  color: "#4a90b8", label: "1900–1909" },
  { decade: 1910,  color: "#3aada0", label: "1910–1919" },
  { decade: 1920,  color: "#3ab87a", label: "1920–1929" },
  { decade: 1930,  color: "#6abf50", label: "1930–1939" },
  { decade: 1940,  color: "#a8c040", label: "1940–1949" },
  { decade: 1950,  color: "#d4b830", label: "1950–1959" },
  { decade: 1960,  color: "#e09030", label: "1960–1969" },
  { decade: 1970,  color: "#e06830", label: "1970–1979" },
  { decade: 1980,  color: "#d84040", label: "1980–1989" },
  { decade: 1990,  color: "#c030a0", label: "1990–1999" },
  { decade: 2000,  color: "#9030c8", label: "2000–2009" },
  { decade: 2010,  color: "#6030e0", label: "2010–2019" },
  { decade: 2020,  color: "#3050f0", label: "2020–present" },
];

function getDecadeEntry(dateStr) {
  if (!dateStr) return DECADE_PALETTE[0];
  const match = dateStr.match(/\b(1[89]\d\d|20\d\d)\b/);
  if (!match) return DECADE_PALETTE[0];
  const year = parseInt(match[1]);
  if (year < 1900) return DECADE_PALETTE[1]; // 1800s bucket
  // Find best matching decade
  const decade = Math.floor(year / 10) * 10;
  return DECADE_PALETTE.find(d => d.decade === decade) || DECADE_PALETTE[0];
}

function renderMap(specimens) {
  const mapEl    = document.getElementById("species-map");
  const mapPanel = document.getElementById("map-panel");

  if (leafletMap) { leafletMap.remove(); leafletMap = null; }

  // readSpecimens answers { error } (not an array) when the request is refused.
  if (!Array.isArray(specimens) || specimens.length === 0) {
    mapPanel.style.display = "none";
    return;
  }

  mapPanel.style.display = "block";

  leafletMap = L.map(mapEl, { zoomControl: true, attributionControl: false });
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18 }).addTo(leafletMap);

  const bounds = [];
  const usedDecades = new Set();

  specimens.forEach((sp) => {
    const isVerbatim = sp.confidence === "verbatim";
    const radius     = isVerbatim ? 9 : 5;
    const decEntry   = getDecadeEntry(sp.collectionDate);
    const color      = decEntry.color;
    const border     = isVerbatim ? "#fff" : color;
    const weight     = isVerbatim ? 1.5 : 0.8;

    usedDecades.add(decEntry);

    const marker = L.circleMarker([sp.lat, sp.lng], {
      radius,
      fillColor:   color,
      color:       border,
      weight,
      opacity:     0.9,
      fillOpacity: isVerbatim ? 0.9 : 0.6,
    }).addTo(leafletMap);

    const popupLines = [
      `<strong>${sp.source_image}</strong>`,
      sp.locality       ? `📍 ${sp.locality}`        : null,
      sp.country        ? `🌍 ${sp.country}`          : null,
      sp.collectionDate ? `📅 ${sp.collectionDate}`   : null,
      `<em>GPS: ${sp.confidence} · ${isVerbatim ? "large dot" : "small dot"}</em>`,
    ].filter(Boolean).join("<br>");

    marker.bindPopup(popupLines, { maxWidth: 260 });
    bounds.push([sp.lat, sp.lng]);
  });

  if (bounds.length === 1) {
    leafletMap.setView(bounds[0], 8);
  } else {
    leafletMap.fitBounds(bounds, { padding: [24, 24] });
  }

  // Build dynamic legend
  buildMapLegend(usedDecades);
}

function buildMapLegend(usedDecades) {
  const legend = document.getElementById("map-legend");
  legend.innerHTML = "";

  // GPS size section
  const sizeSection = document.createElement("div");
  sizeSection.className = "legend-section";

  [
    { r: 9, label: "Verbatim GPS",  border: "#fff"  },
    { r: 5, label: "Inferred GPS",  border: "transparent" },
  ].forEach(({ r, label, border }) => {
    const item = document.createElement("span");
    item.className = "legend-item";
    item.innerHTML = `
      <svg width="${r*2+4}" height="${r*2+4}" viewBox="0 0 ${r*2+4} ${r*2+4}">
        <circle cx="${r+2}" cy="${r+2}" r="${r}" fill="#aaa" stroke="${border}" stroke-width="1.5"/>
      </svg>
      <span class="legend-label">${label}</span>`;
    sizeSection.appendChild(item);
  });
  legend.appendChild(sizeSection);

  // Divider
  const div = document.createElement("div");
  div.className = "legend-divider";
  legend.appendChild(div);

  // Date colour section — sorted by decade, only ones used
  const dateSection = document.createElement("div");
  dateSection.className = "legend-section legend-dates";

  const sorted = [...usedDecades].sort((a, b) => {
    if (a.decade === null) return -1;
    if (b.decade === null) return 1;
    return a.decade - b.decade;
  });

  sorted.forEach(({ color, label }) => {
    const item = document.createElement("span");
    item.className = "legend-item";
    item.innerHTML = `
      <span class="legend-dot-sq" style="background:${color}"></span>
      <span class="legend-label">${label}</span>`;
    dateSection.appendChild(item);
  });
  legend.appendChild(dateSection);
}


// ── Parse and render summary ─────────────────────────────
const SECTION_DEFS = [
  { key: "taxonomy",         number: "1", title: "Taxonomy" },
  { key: "geographic_range", number: "2", title: "Geographic Range" },
  { key: "habitat",          number: "3", title: "Habitat" },
  { key: "ecology",          number: "4", title: "Ecology" },
  { key: "use_and_trade",    number: "5", title: "Use and Trade" },
  { key: "threats",          number: "6", title: "Threats and Conservation Actions" },
];

function renderSummary(summary) {
  els.sectionNav.innerHTML  = "";
  els.summaryBody.innerHTML = "";

  // Legacy plain text fallback
  if (summary._legacy) {
    const sections = parseSections(summary.raw);
    if (sections.length === 0) {
      const pre = document.createElement("div");
      pre.className = "section-body raw-text";
      pre.textContent = summary.raw;
      els.summaryBody.appendChild(pre);
      return;
    }
    renderSectionBlocks(sections.map((s, i) => ({
      number: String(i + 1), title: s.title, content: s.content,
    })));
    setupScrollSpy(sections.length);
    return;
  }

  // Structured JSON summary
  const secs = summary.sections || {};

  // Show generated date in meta bar
  if (summary.generated_at) {
    const d = new Date(summary.generated_at).toLocaleDateString();
    const lang = summary.language ? ` · ${summary.language}` : "";
    const existing = els.speciesMeta.textContent;
    if (!existing.includes("Generated")) {
      els.speciesMeta.textContent = [existing, `Generated ${d}${lang}`].filter(Boolean).join(" · ");
    }
  }

  const blocks = SECTION_DEFS.map(def => ({
    number:  def.number,
    title:   def.title,
    content: secs[def.key] || "No information available from specimen records.",
  }));

  renderSectionBlocks(blocks);
  setupScrollSpy(blocks.length);
}

function renderSectionBlocks(blocks) {
  blocks.forEach((sec, i) => {
    const color = SECTION_COLORS[i % SECTION_COLORS.length];

    const pill = document.createElement("button");
    pill.className = "nav-pill";
    pill.dataset.section = i;
    const dot = document.createElement("span");
    dot.className = "nav-dot";
    dot.style.color = color;
    pill.appendChild(dot);
    pill.appendChild(document.createTextNode(sec.title));
    pill.addEventListener("click", () =>
      document.getElementById(`section-${i}`)?.scrollIntoView({ behavior: "smooth" })
    );
    els.sectionNav.appendChild(pill);

    const block = document.createElement("div");
    block.className = "section-block";
    block.id = `section-${i}`;

    const header = document.createElement("div");
    header.className = "section-header";
    const numBadge = document.createElement("div");
    numBadge.className = "section-number";
    numBadge.style.background = color;
    numBadge.textContent = sec.number;
    const titleEl = document.createElement("div");
    titleEl.className = "section-title";
    titleEl.style.color = color;
    titleEl.textContent = sec.title;
    header.appendChild(numBadge);
    header.appendChild(titleEl);

    const body = document.createElement("div");
    body.className = "section-body";
    body.innerHTML = formatSectionContent(sec.content);

    block.appendChild(header);
    block.appendChild(body);
    els.summaryBody.appendChild(block);
  });
}

// ── Parse numbered sections (legacy .txt fallback) ────────
function parseSections(text) {
  // Match lines like "1. Taxonomy" or "1. TAXONOMY"
  const sectionRegex = /^(\d+)\.\s+([A-Z][^\n]+)/gm;
  const matches = [];
  let m;
  while ((m = sectionRegex.exec(text)) !== null) {
    matches.push({ number: m[1], title: toTitleCase(m[2].trim()), index: m.index, matchLen: m[0].length });
  }

  if (matches.length === 0) return [];

  return matches.map((match, i) => {
    const start = match.index + match.matchLen;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const content = text.slice(start, end).trim();
    return { number: match.number, title: match.title, content };
  });
}

function toTitleCase(str) {
  return str
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// ── Format section content into HTML ─────────────────────
function formatSectionContent(raw) {
  const paragraphs = [];
  let current = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (current.length) { paragraphs.push(current); current = []; }
    } else {
      current.push(trimmed);
    }
  }
  if (current.length) paragraphs.push(current);

  const out = [];

  for (const para of paragraphs) {
    const allBullets = para.every((l) => l.startsWith("* "));
    if (allBullets) {
      para.forEach((l) => out.push(`<div class="bullet-line">${formatInline(l.slice(2))}</div>`));
      continue;
    }

    if (para.length === 1 && para[0].startsWith("* ")) {
      out.push(`<div class="bullet-line">${formatInline(para[0].slice(2))}</div>`);
      continue;
    }

    if (/^[A-Z][A-Za-z ]+:/.test(para[0])) {
      const colonIdx = para[0].indexOf(":");
      const head = para[0].slice(0, colonIdx);
      const restText = para[0].slice(colonIdx + 1).trim();
      out.push(`<p><strong>${head}:</strong>${restText ? " " + formatInline(restText) : ""}</p>`);
      if (para.length > 1) {
        out.push(`<p>${para.slice(1).map(formatInline).join(" ")}</p>`);
      }
      continue;
    }

    out.push(`<p>${para.map(formatInline).join(" ")}</p>`);
  }

  // After building HTML, inject thumbnails for any source_image references
  const html = out.join("\n");
  return injectThumbnails(html);
}

// ── Inject thumbnails for source_image mentions ───────────
// Matches patterns like:
//   source_image: abc123, def456
//   (source_image: abc123, def456)
//   source_image: abc123
// Same photo icon as the "Add Images to Project" button.
const SOURCE_ICON = `<svg class="source-ref-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;

// The file:// URL of an absolute local path (macOS, Linux, Windows drive or
// UNC path), or null. Each path segment is percent-encoded, so file and
// folder names containing #, %, ? or spaces still load.
function fileUri(p) {
  if (!p) return null;
  const s = String(p).replace(/\\/g, "/");
  const enc = (rest) => rest.split("/").map(encodeURIComponent).join("/");
  if (s.startsWith("//")) {                 // \\server\share\… → file://server/share/…
    const [host, ...rest] = s.slice(2).split("/");
    return `file://${host}/${enc(rest.join("/"))}`;
  }
  const drive = /^[A-Za-z]:(?=\/)/.exec(s); // C:\… → file:///C:/…
  return drive ? `file:///${drive[0]}${enc(s.slice(2))}` : `file://${enc(s)}`;
}

function injectThumbnails(html) {
  // Match "source_image:" followed by a comma-separated list of hex-like stems
  return html.replace(
    /(?:source(?:_image)?|fuente|fonte|quelle|источник|来源|bron|source_img):\s*([\w\-.,\s]+?)(?=[);,<]|$)/gi,
    (match, stemList) => {
      const stems = stemList.split(",").map((s) => s.trim()).filter(Boolean);
      const thumbs = stems.map((stem) => {
        // Strip common extensions that Gemini may include in citations
        const cleanStem = stem.replace(/\.(json|jpg|jpeg|png|tif|tiff|webp|jfif|bmp|heic|heif|jp2)$/i, "");
        const filePath = state.picsMap[cleanStem] || state.picsMap[stem];
        if (!filePath) {
          return `<span class="img-stem missing" title="Image not found: ${cleanStem}">${cleanStem}</span>`;
        }
        const uri = fileUri(filePath);
        // Inline citation: photo icon + file name. Hover shows a thumbnail
        // (#source-preview); click opens the lightbox.
        return `<span class="source-ref" role="button" tabindex="0" data-src="${uri}" data-name="${cleanStem}">` +
          `${SOURCE_ICON}<span class="source-ref-name">${cleanStem}</span></span>`;
      });

      return thumbs.join(", ");
    }
  );
}

function formatInline(text) {
  text = text.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(?<!\*)\*(?!\*)(.+?)\*(?!\*)/g, "<em>$1</em>");
  text = injectThumbnails(text);
  return text;
}

// ── Scroll spy ───────────────────────────────────────────
function setupScrollSpy(count) {
  const pills = els.sectionNav.querySelectorAll(".nav-pill");
  const sections = Array.from({ length: count }, (_, i) => $(`section-${i}`)).filter(Boolean);

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          const idx = parseInt(entry.target.id.replace("section-", ""));
          pills.forEach((p, i) => p.classList.toggle("active", i === idx));
        }
      });
    },
    { root: els.summaryBody, threshold: 0.3 }
  );

  sections.forEach((s) => observer.observe(s));
}

;

// ── Helpers ──────────────────────────────────────────────
function showWelcome() {
  els.viewer.classList.add("hidden");
  els.welcome.classList.remove("hidden");
}

// ── Lightbox ──────────────────────────────────────────────
const lightbox     = document.getElementById("lightbox");
const lbBackdrop   = document.getElementById("lightbox-backdrop");
const lbImg        = document.getElementById("lightbox-img");
const lbCaption    = document.getElementById("lightbox-caption");
const lbClose      = document.getElementById("lightbox-close");
const lbInner      = document.getElementById("lightbox-inner");

// ── Zoom state ────────────────────────────────────────────
let lbScale  = 1;
let lbTransX = 0;
let lbTransY = 0;
let lbDragging = false;
let lbDragStart = { x: 0, y: 0 };

const LB_MIN = 0.5;
const LB_MAX = 8;

function lbApplyTransform() {
  lbImg.style.transform = `translate(${lbTransX}px, ${lbTransY}px) scale(${lbScale})`;
}

function lbReset() {
  lbScale  = 1;
  lbTransX = 0;
  lbTransY = 0;
  lbApplyTransform();
}

function openLightbox(src, caption) {
  lbReset();
  lbImg.src = src;
  lbImg.alt = caption;
  lbCaption.textContent = caption;
  lightbox.classList.remove("hidden");
  document.addEventListener("keydown", onLbKey);
}

function closeLightbox() {
  lightbox.classList.add("hidden");
  lbImg.src = "";
  lbReset();
  document.removeEventListener("keydown", onLbKey);
}

function onLbKey(e) {
  if (e.key === "Escape") closeLightbox();
  if (e.key === "0") lbReset();
}

// Scroll to zoom
lbImg.addEventListener("wheel", (e) => {
  e.preventDefault();
  const delta  = e.deltaY > 0 ? 0.9 : 1.1;
  const newScale = Math.min(LB_MAX, Math.max(LB_MIN, lbScale * delta));

  // Zoom toward cursor position
  const rect   = lbImg.getBoundingClientRect();
  const offsetX = e.clientX - rect.left - rect.width  / 2;
  const offsetY = e.clientY - rect.top  - rect.height / 2;
  lbTransX += offsetX * (1 - delta);
  lbTransY += offsetY * (1 - delta);

  lbScale = newScale;
  lbApplyTransform();
}, { passive: false });

// Drag to pan
lbImg.addEventListener("mousedown", (e) => {
  if (lbScale <= 1) return;
  lbDragging = true;
  lbDragStart = { x: e.clientX - lbTransX, y: e.clientY - lbTransY };
  lbImg.style.cursor = "grabbing";
  e.preventDefault();
});

window.addEventListener("mousemove", (e) => {
  if (!lbDragging) return;
  lbTransX = e.clientX - lbDragStart.x;
  lbTransY = e.clientY - lbDragStart.y;
  lbApplyTransform();
});

window.addEventListener("mouseup", () => {
  lbDragging = false;
  lbImg.style.cursor = lbScale > 1 ? "grab" : "zoom-in";
});

// Double-click to zoom in / reset
lbImg.addEventListener("dblclick", (e) => {
  if (lbScale > 1) {
    lbReset();
    lbImg.style.cursor = "zoom-in";
  } else {
    lbScale  = 3;
    const rect   = lbImg.getBoundingClientRect();
    lbTransX = (rect.width  / 2 - (e.clientX - rect.left)) * (3 - 1);
    lbTransY = (rect.height / 2 - (e.clientY - rect.top))  * (3 - 1);
    lbApplyTransform();
    lbImg.style.cursor = "grab";
  }
});

// Zoom hint in caption
const lbHint = document.createElement("div");
lbHint.style.cssText = "font-size:10px;color:var(--text-dim);margin-top:4px";
lbHint.textContent   = "Scroll to zoom · Drag to pan · Double-click to reset";
lbCaption.after(lbHint);

lbBackdrop.addEventListener("click", closeLightbox);
lbClose.addEventListener("click", closeLightbox);

// ── Source citations: hover preview + click to open the lightbox ──
// One floating preview shared by every citation; it is fixed-positioned so the
// summary's scroll container can't clip it.
const sourcePreview = document.createElement("div");
sourcePreview.id = "source-preview";
sourcePreview.className = "hidden";
sourcePreview.innerHTML = `<img alt=""/><div class="source-preview-name"></div>`;
document.body.appendChild(sourcePreview);
const sourcePreviewImg  = sourcePreview.querySelector("img");
const sourcePreviewName = sourcePreview.querySelector(".source-preview-name");
let sourcePreviewRef = null, sourcePreviewHide = null;

function showSourcePreview(ref) {
  clearTimeout(sourcePreviewHide);
  if (sourcePreviewRef === ref && !sourcePreview.classList.contains("hidden")) return;
  sourcePreviewRef = ref;
  sourcePreview.classList.remove("img-error");
  sourcePreviewImg.onerror = () => sourcePreview.classList.add("img-error");
  sourcePreviewImg.src = ref.dataset.src;
  sourcePreviewName.textContent = ref.dataset.name;
  sourcePreview.classList.remove("hidden");
  // Above the citation, or below it when there isn't room; kept inside the window.
  const r = ref.getBoundingClientRect(), p = sourcePreview.getBoundingClientRect(), gap = 6;
  const top  = r.top - p.height - gap >= 8 ? r.top - p.height - gap : r.bottom + gap;
  const left = Math.min(Math.max(8, r.left), window.innerWidth - p.width - 8);
  sourcePreview.style.top  = `${top}px`;
  sourcePreview.style.left = `${left}px`;
}
function hideSourcePreviewSoon() {
  clearTimeout(sourcePreviewHide);
  sourcePreviewHide = setTimeout(() => { sourcePreview.classList.add("hidden"); sourcePreviewRef = null; }, 150);
}
function openSourceRef(ref) {
  sourcePreview.classList.add("hidden");
  openLightbox(ref.dataset.src, ref.dataset.name);
}

els.summaryBody.addEventListener("mouseover", (e) => {
  const ref = e.target.closest(".source-ref");
  if (ref) showSourcePreview(ref);
});
els.summaryBody.addEventListener("mouseout", (e) => {
  const ref = e.target.closest(".source-ref");
  if (ref && !ref.contains(e.relatedTarget)) hideSourcePreviewSoon();
});
els.summaryBody.addEventListener("focusin", (e) => {
  const ref = e.target.closest(".source-ref");
  if (ref) showSourcePreview(ref);
});
els.summaryBody.addEventListener("focusout", (e) => {
  if (e.target.closest(".source-ref")) hideSourcePreviewSoon();
});
els.summaryBody.addEventListener("click", (e) => {
  const ref = e.target.closest(".source-ref");
  if (ref) openSourceRef(ref);
});
els.summaryBody.addEventListener("keydown", (e) => {
  const ref = e.target.closest(".source-ref");
  if (ref && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openSourceRef(ref); }
});
document.addEventListener("scroll", () => sourcePreview.classList.add("hidden"), true);
// Moving onto the preview keeps it open; clicking it opens the lightbox.
sourcePreview.addEventListener("mouseenter", () => clearTimeout(sourcePreviewHide));
sourcePreview.addEventListener("mouseleave", hideSourcePreviewSoon);
sourcePreview.addEventListener("click", () => { if (sourcePreviewRef) openSourceRef(sourcePreviewRef); });

// ── Settings modal ────────────────────────────────────────
const settingsModal   = document.getElementById("settings-modal");
const settingsBackdrop= document.getElementById("settings-backdrop");
const settingsClose   = document.getElementById("settings-close");
const apiKeyInput     = document.getElementById("api-key-input");
const keyToggle       = document.getElementById("key-toggle");
const saveKeyBtn      = document.getElementById("save-key-btn");

// Field schemas for the advanced settings sections (VoucherVision + Red List).
// Fields shown under Settings → Advanced. Everything else in the
// vouchervision / redlist blocks (remote VoucherVisionGO backend, API bases,
// OCR-only / notebook modes) stays editable in settings.json only.
const THINKING_LEVELS = [["low", "Low"], ["medium", "Medium"], ["high", "High"]];
const VV_FIELDS = [
  { key: "llmModel",          label: "Parsing model",          type: "text" },
  { key: "engines",           label: "OCR model(s)",           type: "text", hint: "Comma-separated; each model reads the label and the text is combined." },
  { key: "ocrThinkingLevel",  label: "OCR thinking level",     type: "select", options: THINKING_LEVELS },
  { key: "llmThinkingLevel",  label: "Parsing thinking level", type: "select", options: THINKING_LEVELS },
  { key: "prompt",            label: "Prompt",                 type: "text" },
  { key: "geminiConcurrency", label: "Gemini calls at once",   type: "number" },
  { key: "prepConcurrency",   label: "Images prepared at once", type: "number" },
  { key: "submitTimeoutMs",   label: "Request timeout (ms)",   type: "number" },
  { key: "maxRetries",        label: "Retries",                type: "number" },
];
const REDLIST_FIELDS = [
  { key: "model",     label: "Model",        type: "text" },
  { key: "timeoutMs", label: "Timeout (ms)", type: "number" },
  { key: "inferHabitat", label: "Infer IUCN habitat categories", type: "bool" },
];

function renderSettingsFields(container, fields, values, prefix) {
  if (!container) return;
  const esc = (s) => String(s == null ? "" : s).replace(/"/g, "&quot;");
  container.innerHTML = fields.map(f => {
    const id = `${prefix}-field-${f.key}`;
    const v = values ? values[f.key] : undefined;
    const hint = f.hint ? `<span class="field-hint">${esc(f.hint)}</span>` : "";
    if (f.type === "bool") {
      return `<label class="settings-check"><input type="checkbox" id="${id}" ${v ? "checked" : ""}/> ${f.label}</label>`;
    }
    if (f.type === "select") {
      const opts = f.options.map(([val, text]) =>
        `<option value="${esc(val)}" ${String(v) === val ? "selected" : ""}>${esc(text)}</option>`).join("");
      return `<label class="settings-field"><span class="field-label">${f.label}</span><select id="${id}">${opts}</select>${hint}</label>`;
    }
    const t = f.type === "number" ? "number" : "text";
    return `<label class="settings-field"><span class="field-label">${f.label}</span>` +
      `<input type="${t}" id="${id}" value="${esc(v)}" autocomplete="off"/>${hint}</label>`;
  }).join("");
}

function collectSettingsFields(fields, prefix) {
  const out = {};
  for (const f of fields) {
    const el = document.getElementById(`${prefix}-field-${f.key}`);
    if (!el) continue;
    if (f.type === "bool") out[f.key] = el.checked;
    else if (f.type === "number") { const n = parseFloat(el.value); if (Number.isFinite(n)) out[f.key] = n; }
    else out[f.key] = el.value;
  }
  return out;
}

async function openSettings() {
  const [outputRoot, apiKey, vv, rl] = await Promise.all([
    window.api.getOutputRoot(),
    window.api.getApiKey(),
    window.api.getVvSettings(),
    window.api.getRedlistSettings(),
  ]);
  // A refused request (no verified session) must not fill the form with
  // { error } objects that a later Save would write back.
  const refused = [outputRoot, apiKey, vv, rl].find(r => r && r.error);
  if (refused) { alert(refused.error); return; }
  document.getElementById("output-root-input").value = outputRoot;
  apiKeyInput.value = apiKey;
  renderSettingsFields(document.getElementById("vv-settings-fields"), VV_FIELDS, vv, "vv");
  renderSettingsFields(document.getElementById("redlist-settings-fields"), REDLIST_FIELDS, rl, "rl");
  settingsModal.classList.remove("hidden");
}
document.getElementById("settings-btn").addEventListener("click", openSettings);

document.getElementById("browse-root-btn").addEventListener("click", async () => {
  const folder = await window.api.browseForFolder();
  if (typeof folder === "string" && folder) document.getElementById("output-root-input").value = folder;
});

function closeSettings() { settingsModal.classList.add("hidden"); }
settingsBackdrop.addEventListener("click", closeSettings);
settingsClose.addEventListener("click", closeSettings);

keyToggle.addEventListener("click", () => {
  apiKeyInput.type = apiKeyInput.type === "password" ? "text" : "password";
});

saveKeyBtn.addEventListener("click", async () => {
  const results = await Promise.all([
    window.api.setOutputRoot(document.getElementById("output-root-input").value.trim()),
    window.api.setApiKey(apiKeyInput.value.trim()),
    window.api.setVvSettings(collectSettingsFields(VV_FIELDS, "vv")),
    window.api.setRedlistSettings(collectSettingsFields(REDLIST_FIELDS, "rl")),
  ]);
  const refused = results.find(r => r && r.error);
  if (refused) { alert(`Could not save settings: ${refused.error}`); return; }
  closeSettings();
  // If output root changed, reload
  if (state.rootDir !== document.getElementById("output-root-input").value.trim()) {
    await loadFromOutputRoot();
  }
});


// ── Pipeline panel ────────────────────────────────────────
const pipelinePanel    = document.getElementById("pipeline-panel");
const pipelineTitle    = document.getElementById("pipeline-title");
const pipelineClose    = document.getElementById("pipeline-close");
const pipelineLog      = document.getElementById("pipeline-log");
const pipelineBar      = document.getElementById("pipeline-progress-bar");
const pipelineStatus   = document.getElementById("pipeline-status-text");
const pipelineCancelBtn= document.getElementById("pipeline-cancel-btn");
const pipelineDoneBtn  = document.getElementById("pipeline-done-btn");

let pipelineTotal = 0;
let pipelineDone  = 0;

function openPipelinePanel(title) {
  pipelineTitle.textContent = title;
  pipelineLog.innerHTML = "";
  pipelineBar.style.width = "0%";
  pipelineStatus.textContent = "";
  pipelineClose.disabled = true;
  pipelineCancelBtn.disabled = false;
  pipelineDoneBtn.classList.add("hidden");
  pipelineTotal = 0;
  pipelineDone  = 0;
  pipelinePanel.classList.remove("hidden");
}

function closePipelinePanel() {
  pipelinePanel.classList.add("hidden");
  pipelineDoneBtn.classList.add("hidden");
  window.api.offPipelineEvent();
  if (state.active && state.rootDir) {
    window.api.refreshSpecies(state.rootDir, state.active).then(result => {
      const sp = state.species.find(s => s.name === state.active);
      if (sp) {
        sp.hasSummary    = result && !result.error ? result.hasSummary    : true;
        sp.specimenCount = result && !result.error ? result.specimenCount : sp.specimenCount;
        renderSpeciesList();
        updateStats();
        selectSpecies(sp);
      }
    });
  }
}

pipelineClose.addEventListener("click", closePipelinePanel);
pipelineDoneBtn.addEventListener("click", closePipelinePanel);
document.getElementById("pipeline-backdrop").addEventListener("click", () => {
  if (!pipelineClose.disabled) closePipelinePanel();
});

pipelineCancelBtn.addEventListener("click", async () => {
  await window.api.cancelPipeline();
  appendLog(null, "cancelled", "Pipeline cancelled by user.");
  pipelineClose.disabled    = false;
  pipelineCancelBtn.disabled = true;
  generateBtn.disabled      = false;
  runAllBtn.disabled        = false;
  pipelineStatus.textContent = "Cancelled.";
});

function appendLog(species, status, message) {
  const row = document.createElement("div");
  row.className = "log-row";

  if (species) {
    const sp = document.createElement("span");
    sp.className = "log-species";
    sp.textContent = species.replace(/_/g, " ");
    row.appendChild(sp);
  }

  const st = document.createElement("span");
  st.className = `log-status ${status}`;
  st.textContent = status;
  row.appendChild(st);

  if (message) {
    const msg = document.createElement("span");
    msg.className = "log-msg";
    msg.textContent = message;
    row.appendChild(msg);
  }

  pipelineLog.appendChild(row);
  pipelineLog.scrollTop = pipelineLog.scrollHeight;
}

async function reloadSpeciesList() {
  if (!state.rootDir) return;
  for (const sp of state.species) {
    const result = await window.api.refreshSpecies(state.rootDir, sp.name);
    if (result && !result.error) {
      sp.hasSummary    = result.hasSummary;
      sp.specimenCount = result.specimenCount;
    }
  }
  state.filtered = state.species.filter(s =>
    !els.searchInput.value || s.name.toLowerCase().includes(els.searchInput.value.toLowerCase())
  );
  renderSpeciesList();
  updateStats();
}

function setupPipelineEvents() {
  window.api.offPipelineEvent();
  window.api.onPipelineEvent((msg) => {
    switch (msg.event) {
      case "start":
        pipelineTotal = msg.total || 0;
        pipelineStatus.textContent = `0 / ${pipelineTotal} species`;
        break;
      case "progress":
        appendLog(msg.species, msg.status, msg.message);
        break;
      case "done":
        pipelineDone++;
        appendLog(msg.species, "done", "Summary written ✓");
        if (pipelineTotal > 0) {
          pipelineBar.style.width = `${Math.round((pipelineDone / pipelineTotal) * 100)}%`;
          pipelineStatus.textContent = `${pipelineDone} / ${pipelineTotal} complete`;
        }
        break;
      case "error":
        appendLog(msg.species, "error", msg.message);
        break;
      case "fatal":
        appendLog(null, "error", msg.message);
        pipelineClose.disabled = false;
        pipelineCancelBtn.disabled = true;
        break;
      case "finish":
        pipelineBar.style.width = "100%";
        pipelineStatus.textContent = `Finished — ${msg.succeeded} succeeded, ${msg.failed} failed`;
        pipelineTitle.textContent = "Pipeline complete";
        pipelineClose.disabled = false;
        pipelineCancelBtn.disabled = true;
        pipelineDoneBtn.classList.remove("hidden");
        runAllBtn.disabled = false;
        generateBtn.disabled = false;
        break;
      case "closed":
        if (msg.code !== 0 && pipelineClose.disabled) {
          pipelineClose.disabled = false;
          pipelineCancelBtn.disabled = true;
        }
        break;
    }
  });
}

async function runPipeline(speciesName, language) {
  const apiKey = await window.api.getApiKey();
  if (!apiKey) {
    openPipelinePanel("Error");
    appendLog(null, "error", "No Gemini API key set. Open Settings (⚙) to add one.");
    pipelineClose.disabled = false;
    pipelineCancelBtn.disabled = true;
    return;
  }

  // Check species has specimens before running
  if (speciesName) {
    const sp = state.species.find(s => s.name === speciesName);
    if (sp && sp.specimenCount === 0) {
      openPipelinePanel("Error");
      appendLog(null, "error", `No records found for ${sp.displayName}. Please process images first.`);
      pipelineClose.disabled = false;
      pipelineCancelBtn.disabled = true;
      return;
    }
  }

  const title = speciesName
    ? `Summarizing: ${speciesName.replace(/_/g, " ")} (${language || "English"})`
    : `Summarizing all species (${language || "English"})…`;
  openPipelinePanel(title);
  runAllBtn.disabled   = true;
  generateBtn.disabled = true;
  setupPipelineEvents();

  const result = await window.api.runPipeline(state.rootDir, speciesName || null, language || "English");
  if (result && result.error) {
    appendLog(null, "error", result.error);
    pipelineClose.disabled   = false;
    pipelineCancelBtn.disabled = true;
    runAllBtn.disabled   = false;
    generateBtn.disabled = false;
  }
}

// Run all button — also shows language picker
runAllBtn.addEventListener("click", () => {
  if (!state.rootDir) return;
  openLangPicker(null);
});

// Per-species summarize button — shows language picker
generateBtn.addEventListener("click", () => {
  if (!state.rootDir || !state.active) return;
  openLangPicker(state.active);
});



// ── Voucher pipeline ──────────────────────────────────────
const voucherPanel       = document.getElementById("voucher-panel");
const voucherTitle       = document.getElementById("voucher-title");
const voucherClose       = document.getElementById("voucher-close");
const voucherLog         = document.getElementById("voucher-log");
const voucherBar         = document.getElementById("voucher-progress-bar");
const voucherStatus      = document.getElementById("voucher-status-text");
const voucherCancelBtn   = document.getElementById("voucher-cancel-btn");
const voucherThenSumBtn  = document.getElementById("voucher-then-summarize-btn");

// Footer status while transcription runs: spinner + "n / m images transcribed"
// ("read" for OCR).
function setVoucherBusy(text) {
  voucherStatus.innerHTML = `<span class="voucher-busy"><span class="spinner"></span><span></span></span>`;
  voucherStatus.querySelector(".voucher-busy > span:last-child").textContent = text;
}
function setVoucherProgress(current, total, verb = "transcribed") {
  const pct = total ? Math.round((current / total) * 100) : 0;
  voucherBar.style.width = `${Math.max(3, pct)}%`;
  setVoucherBusy(`${current} / ${total} images ${verb}`);
}
function stopVoucherSpinner() {
  const spin = voucherStatus.querySelector(".voucher-busy .spinner");
  if (spin) spin.remove();
}

function openVoucherPanel(title) {
  voucherTitle.textContent = title;
  voucherLog.innerHTML     = "";
  voucherBar.style.width   = "0%";
  setVoucherBusy("Starting…");
  voucherClose.disabled    = true;
  voucherCancelBtn.disabled= false;
  voucherThenSumBtn.classList.add("hidden");
  voucherPanel.classList.remove("hidden");
}

function closeVoucherPanel() {
  voucherPanel.classList.add("hidden");
  voucherThenSumBtn.classList.add("hidden");
  window.api.offVoucherEvent();
}

function appendVoucherLog(status, message) {
  const row = document.createElement("div");
  row.className = "log-row";
  const st = document.createElement("span");
  st.className = `log-status ${status}`;
  st.textContent = status;
  row.appendChild(st);
  if (message) {
    const msg = document.createElement("span");
    msg.className = "log-msg";
    msg.textContent = message.trim();
    row.appendChild(msg);
  }
  voucherLog.appendChild(row);
  voucherLog.scrollTop = voucherLog.scrollHeight;
}

voucherClose.addEventListener("click", closeVoucherPanel);
document.getElementById("voucher-backdrop").addEventListener("click", () => {
  if (!voucherClose.disabled) closeVoucherPanel();
});

voucherCancelBtn.addEventListener("click", async () => {
  await window.api.cancelPipeline();
  appendVoucherLog("cancelled", "Cancelled by user.");
  voucherClose.disabled    = false;
  voucherCancelBtn.disabled= true;
});

function appendVoucherRawLog(message) {
  if (!message || !message.trim()) return;
  const row = document.createElement("div");
  row.className = "log-row";
  const msg = document.createElement("span");
  msg.className = "log-msg";
  msg.style.fontFamily = "var(--font-mono)";
  msg.style.fontSize = "11px";
  msg.textContent = message.trim();
  row.appendChild(msg);
  voucherLog.appendChild(row);
  voucherLog.scrollTop = voucherLog.scrollHeight;
}

// Core voucher pipeline runner — called from createSpeciesBtn, addImagesBtn,
// and transcribePending (the species page's "not transcribed yet" button and
// the GBIF tab's "Create species project…").
// When nothing at all is transcribed, the species is deleted only if
// opts.cleanupOnFail is set (New Species, right after creating it); every other
// caller keeps the species and its images so the user can try again. Callers
// refresh the species with reloadSpecies() after the run. opts.mode "ocr"
// reads printed text with Tesseract on this computer instead of Gemini; a mode
// given is stored for the species unless opts.keepMode is set.
async function runVoucherPipeline(rootDir, speciesName, opts = {}) {
  const ocr = opts.mode === "ocr";
  const displayName = speciesName.replace(/_/g, " ");
  openVoucherPanel(ocr ? `Reading text — ${displayName}` : `Processing images — ${displayName}`);

  window.api.offVoucherEvent();
  window.api.onVoucherEvent((msg) => {
    switch (msg.event) {
      case "progress":
        appendVoucherLog(msg.status, msg.message);
        if (typeof msg.total === "number") {
          setVoucherProgress(msg.current || 0, msg.total, ocr ? "read" : "transcribed");
        } else {
          if (msg.status === "start")      { voucherBar.style.width = "3%"; setVoucherBusy(msg.message || "Starting…"); }
          if (msg.status === "processing") voucherBar.style.width = "40%";
          if (msg.status === "complete")   voucherBar.style.width = "90%";
        }
        break;
      case "log":
        // verbose VoucherVision output — shown (muted) so real errors aren't hidden
        appendVoucherRawLog(msg.message);
        break;
      case "error":
      case "fatal":
        // Main sends these only when the run ends without a "done" event.
        appendVoucherLog("error", msg.message);
        stopVoucherSpinner();
        if (voucherClose.disabled) { // not after Cancel
          voucherTitle.textContent  = ocr ? "Could not read the text" : "Could not process the images";
          voucherStatus.textContent = "The run stopped. See the message above.";
        }
        voucherClose.disabled    = false;
        voucherCancelBtn.disabled= true;
        break;
      case "done": {
        voucherBar.style.width    = "100%";
        voucherClose.disabled     = false;
        voucherCancelBtn.disabled = true;
        // An OCR run reads text pages, not specimens.
        const failTitle = ocr ? "Reading failed" : "Transcription failed";
        const none      = ocr ? "No text could be read" : "No specimens were transcribed";

        if (msg.cleanup && !opts.cleanupOnFail) {
          // Nothing transcribed, but the species existed before this run: keep it
          // and its images. The caller's reloadSpecies() refreshes and re-selects it.
          voucherTitle.textContent  = failTitle;
          voucherStatus.textContent = `${none}. The images were kept — open the species to try again.`;
          voucherThenSumBtn.classList.add("hidden");
        } else if (msg.cleanup) {
          // Nothing transcribed in a species just created — delete it from DB and disk
          voucherTitle.textContent  = failTitle;
          voucherStatus.textContent = `${none} — removing species.`;
          voucherThenSumBtn.classList.add("hidden");
          window.api.deleteSpecies(rootDir, speciesName).catch(err => ({ error: err.message })).then(res => {
            if (!res || res.error) {
              // Not deleted: keep it listed and say why.
              voucherStatus.textContent = `${none}, and the species could not be removed.`;
              appendVoucherLog("error", `Could not remove the species: ${res ? res.error : "unknown error"}`);
              return;
            }
            if (res.leftover) appendVoucherLog("warn", `Some of the species' files could not be removed. ${leftoverNote(res.leftover)}`);
            state.species  = state.species.filter(s => s.name !== speciesName);
            state.filtered = state.filtered.filter(s => s.name !== speciesName);
            if (state.active === speciesName) {
              state.active = null;
              showWelcome();
            }
            renderSpeciesList();
            updateStats();
          });
        } else {
          // The caller's reloadSpecies() refreshes the species and its counts.
          voucherTitle.textContent  = "Processing complete ✓";
          voucherStatus.textContent = "Ready to summarize";
          voucherThenSumBtn.classList.remove("hidden");
        }
        break;
      }
      case "closed":
        stopVoucherSpinner();
        if (msg.code !== 0 && voucherClose.disabled) {
          voucherClose.disabled    = false;
          voucherCancelBtn.disabled= true;
        }
        break;
    }
  });

  const result = await window.api.runVoucherPipeline(rootDir, speciesName, { mode: opts.mode, keepMode: opts.keepMode === true });
  if (result && result.error) {
    // The run did not start, or stopped without a "done" or "closed" event (no
    // key, another run in progress, an unexpected error). No event will end
    // the busy state, so end it here.
    appendVoucherLog("error", result.error);
    stopVoucherSpinner();
    if (voucherClose.disabled) {
      voucherTitle.textContent  = ocr ? "Could not read the text" : "Could not process the images";
      voucherStatus.textContent = "The run stopped. See the message above.";
    }
    voucherClose.disabled    = false;
    voucherCancelBtn.disabled= true;
  }
}


// ── Add images to an existing species ───────────────────────
// Same mechanism as New species: copy the picked files into <species>/pics/,
// then run transcription, which processes every image without a result. Files
// whose name already has a result are not re-copied.
const addImagesBtn = document.getElementById("add-images-btn");
addImagesBtn.addEventListener("click", async () => {
  if (!state.rootDir || !state.active) return;
  const rootDir = state.rootDir, speciesName = state.active;

  const paths = await window.api.pickImages();
  if (!paths || !paths.length) return;

  // Disabled before the copy so signOutBlocker() also covers the copy.
  addImagesBtn.disabled = true;
  generateBtn.disabled  = true;
  try {
    const res = await window.api.copyImagesToPics(rootDir, speciesName, paths);
    if (!res || res.error) { alert(`Could not add images: ${res ? res.error : "unknown error"}`); return; }
    // Transcribed in the species' mode (Gemini or OCR).
    const run = runVoucherPipeline(rootDir, speciesName, { mode: await speciesModeOf(rootDir, speciesName) });
    if (res.skipped.length) appendVoucherRawLog(`Already transcribed in this project, not re-added: ${res.skipped.join(", ")}`);
    await run;
  } finally {
    addImagesBtn.disabled = false;
    generateBtn.disabled  = false;
  }
  await reloadSpecies(rootDir, speciesName);
});

// The species' transcription mode, "gemini" or "ocr", as main resolves it (the
// stored mode, else the engine of its newest result, else Gemini); undefined
// when it cannot be asked, so main resolves it again when the run starts.
async function speciesModeOf(rootDir, speciesName) {
  const mode = await window.api.speciesMode(rootDir, speciesName).catch(() => null);
  return mode === "gemini" || mode === "ocr" ? mode : undefined;
}

// The species page's "N images not transcribed yet" buttons (mode "gemini" or
// "ocr", which then sticks for the species unless keepMode is set), and the
// GBIF tab's "Create species project…" once the project exists (no mode: the
// species' own): transcribes the images that have no result yet. A failed run
// keeps the species and its images.
async function transcribePending(rootDir, speciesName, mode, { keepMode = false } = {}) {
  if (createSpeciesBtn.disabled || addImagesBtn.disabled) return; // a run is already starting
  // Disabled like Add images, so signOutBlocker() also covers this run.
  addImagesBtn.disabled = true;
  generateBtn.disabled  = true;
  try {
    if (!mode) mode = await speciesModeOf(rootDir, speciesName);
    await runVoucherPipeline(rootDir, speciesName, { cleanupOnFail: false, mode, keepMode });
  } finally {
    addImagesBtn.disabled = false;
    generateBtn.disabled  = false;
  }
  await reloadSpecies(rootDir, speciesName);
}

// After a transcription run: show the new specimens in the counts, map and
// records, and re-select the species if it is still the one on screen.
async function reloadSpecies(rootDir, speciesName) {
  const r  = await window.api.refreshSpecies(rootDir, speciesName);
  const sp = state.rootDir === rootDir && state.species.find(s => s.name === speciesName);
  if (sp && r && !r.error) {
    sp.specimenCount = r.specimenCount;
    sp.hasSummary    = r.hasSummary;
    renderSpeciesList();
    updateStats();
    if (state.active === speciesName) selectSpecies(sp);
  }
}

// "Generate summary now" — hide itself after click so it doesn't linger
voucherThenSumBtn.addEventListener("click", () => {
  voucherThenSumBtn.classList.add("hidden");
  closeVoucherPanel();
  if (state.rootDir && state.active) openLangPicker(state.active);
});

// processImagesBtn removed — image processing triggered from New Species modal only

// ── New species modal ─────────────────────────────────────
const newSpeciesModal   = document.getElementById("new-species-modal");
const newSpeciesClose   = document.getElementById("new-species-close");
const newSpeciesNameInp = document.getElementById("new-species-name");
const newSpeciesError   = document.getElementById("new-species-error");
const newSpeciesStatus  = document.getElementById("new-species-status");
const createSpeciesBtn  = document.getElementById("create-species-btn");
const imageDropZone     = document.getElementById("image-drop-zone");
const imageDropLabel    = document.getElementById("image-drop-label");
const imageDropCount    = document.getElementById("image-drop-count");

const transcribeModeInputs = document.querySelectorAll('input[name="transcribe-mode"]');

let selectedImages = [];

function openNewSpeciesModal() {
  newSpeciesNameInp.value = "";
  // Every new species starts as a herbarium specimen (Gemini).
  transcribeModeInputs.forEach(input => { input.checked = input.value === "gemini"; });
  newSpeciesError.classList.add("hidden");
  newSpeciesStatus.textContent = "";
  selectedImages = [];
  imageDropLabel.textContent = "Click to select images";
  imageDropCount.textContent = "";
  newSpeciesModal.classList.remove("hidden");
  setTimeout(() => newSpeciesNameInp.focus(), 50);
}

function closeNewSpeciesModal() {
  newSpeciesModal.classList.add("hidden");
}

newSpeciesBtn.addEventListener("click", () => {
  if (!state.rootDir) {
    alert("Please set an output folder in Settings before creating a species.");
    document.getElementById("settings-btn").click();
    return;
  }
  openNewSpeciesModal();
});
newSpeciesClose.addEventListener("click", closeNewSpeciesModal);
document.getElementById("new-species-backdrop").addEventListener("click", closeNewSpeciesModal);

// Image selection via click
imageDropZone.addEventListener("click", async () => {
  const paths = await window.api.pickImages();
  if (!paths.length) return;
  selectedImages = paths;
  imageDropLabel.textContent = "Images selected";
  imageDropCount.textContent = `${paths.length} file${paths.length !== 1 ? "s" : ""} ready`;
  imageDropZone.classList.add("has-images");
});

// Create species
createSpeciesBtn.addEventListener("click", async () => {
  newSpeciesError.classList.add("hidden");
  const name = newSpeciesNameInp.value.trim();

  if (!name) {
    newSpeciesError.textContent = "Please enter a species name.";
    newSpeciesError.classList.remove("hidden");
    return;
  }
  if (!selectedImages.length) {
    newSpeciesError.textContent = "Please select at least one image.";
    newSpeciesError.classList.remove("hidden");
    return;
  }

  // "ocr": printed text read by Tesseract on this computer, no Gemini key needed.
  const checked = [...transcribeModeInputs].find(input => input.checked);
  const mode = checked && checked.value === "ocr" ? "ocr" : "gemini";

  createSpeciesBtn.disabled    = true;
  newSpeciesStatus.textContent = "Creating folder and copying images…";

  const result = await window.api.createSpecies(name, selectedImages, { mode });

  if (result.error) {
    newSpeciesError.textContent = result.error;
    newSpeciesError.classList.remove("hidden");
    newSpeciesStatus.textContent = "";
    createSpeciesBtn.disabled    = false;
    return;
  }

  // Add to state and sidebar
  const sp = {
    name:          result.folderName,
    displayName:   name,
    hasSummary:    false,
    specimenCount: 0,
  };
  state.rootDir = result.rootDir;
  state.species.push(sp);
  state.species.sort((a, b) => a.name.localeCompare(b.name));
  state.filtered    = state.species;
  reloadBtn.disabled    = false;
  runAllBtn.disabled    = false;
  newSpeciesBtn.disabled= false;

  renderSpeciesList();
  updateStats();
  closeNewSpeciesModal();

  // Select the species in the viewer
  await selectSpecies(sp);

  // Run VoucherVision directly — images are already in pics/, no re-picking needed.
  // The species was made just now from copies, so a total failure removes it.
  await runVoucherPipeline(result.rootDir, result.folderName, { cleanupOnFail: true, mode });

  createSpeciesBtn.disabled = false;
  // Show the new counts and drop the "not transcribed yet" box drawn before
  // the run. Does nothing if a failed run removed the species.
  await reloadSpecies(result.rootDir, result.folderName);
});

newSpeciesNameInp.addEventListener("keydown", e => {
  if (e.key === "Enter") createSpeciesBtn.click();
});

// ── Delete species modal ──────────────────────────────────
const deleteModal       = document.getElementById("delete-modal");
const deleteBackdrop    = document.getElementById("delete-backdrop");
const deleteModalClose  = document.getElementById("delete-modal-close");
const deleteSpeciesName = document.getElementById("delete-species-name");
const deleteCancelBtn   = document.getElementById("delete-cancel-btn");
const deleteConfirmBtn  = document.getElementById("delete-confirm-btn");

let pendingDelete = null; // { name, displayName }

// How to reach the folder a species delete left behind (deleteSpecies()'s
// `leftover`). Same wording as leftoverNote() in main.js.
function leftoverNote(dir) {
  return `You can delete this folder yourself. Finder hides it because its name starts with a dot, so paste this path into Finder's Go > Go to Folder (Cmd+Shift+G) or File Explorer's address bar:\n${dir}`;
}

function openDeleteModal(sp) {
  pendingDelete = sp;
  deleteSpeciesName.textContent = sp.displayName;
  deleteModal.classList.remove("hidden");
}

function closeDeleteModal() {
  deleteModal.classList.add("hidden");
  pendingDelete = null;
}

deleteBackdrop.addEventListener("click", closeDeleteModal);
deleteModalClose.addEventListener("click", closeDeleteModal);
deleteCancelBtn.addEventListener("click", closeDeleteModal);

deleteConfirmBtn.addEventListener("click", async () => {
  if (!pendingDelete || !state.rootDir) return;

  deleteConfirmBtn.disabled = true;
  deleteConfirmBtn.textContent = "Deleting…";

  // The dialog can be closed while a locked folder is retried, which clears
  // pendingDelete.
  const target = pendingDelete;
  const result = await window.api.deleteSpecies(state.rootDir, target.name);

  if (result.error) {
    alert(`Could not delete: ${result.error}`);
    deleteConfirmBtn.disabled = false;
    deleteConfirmBtn.textContent = "Delete permanently";
    return;
  }

  // Remove from state
  state.species  = state.species.filter(s => s.name !== target.name);
  state.filtered = state.filtered.filter(s => s.name !== target.name);

  // If the deleted species was open in the viewer, go back to welcome
  if (state.active === target.name) {
    state.active      = null;
    state.summaryText = null;
    showWelcome();
    if (leafletMap) { leafletMap.remove(); leafletMap = null; }
    document.getElementById("map-panel").style.display = "none";
  }

  if (pendingDelete === target) closeDeleteModal();
  renderSpeciesList();
  updateStats();
  deleteConfirmBtn.disabled = false;
  deleteConfirmBtn.textContent = "Delete permanently";

  if (result.leftover) {
    alert(`The species was deleted, but some of its files could not be removed. ${leftoverNote(result.leftover)}`);
  } else if (result.folderUntouched) {
    alert(`"${target.displayName}" was removed from your species list. Its folder was not deleted, because it is missing or is not directly inside the output folder.`);
  }
});

// ── Toast ─────────────────────────────────────────────────
// Small transient notification (the ported GBIF/References pages lean on this;
// the rest of the app uses alert()/inline errors).
function toast(message, kind) {
  let host = document.getElementById("toast-host");
  if (!host) {
    host = document.createElement("div");
    host.id = "toast-host";
    document.body.appendChild(host);
  }
  const el = document.createElement("div");
  el.className = "toast" + (kind === "error" ? " error" : "");
  el.textContent = message;
  host.appendChild(el);
  requestAnimationFrame(() => el.classList.add("show"));
  setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => el.remove(), 300);
  }, kind === "error" ? 5000 : 3200);
}

// ── Top-level view tabs (Species / GBIF / References) ─────
function showTab(name) {
  document.querySelectorAll(".app-tab").forEach(t =>
    t.classList.toggle("active", t.dataset.view === name));
  const isSpecies = name === "species";
  $("sidebar").classList.toggle("hidden", !isSpecies);
  $("content").classList.toggle("hidden", !isSpecies);
  $("gbif-panel").classList.toggle("hidden", name !== "gbif");
  $("references-panel").classList.toggle("hidden", name !== "references");
  if (name === "gbif")       GbifPage.show();
  if (name === "references") ReferencesPage.mount();
}

document.querySelectorAll(".app-tab").forEach(t =>
  t.addEventListener("click", () => showTab(t.dataset.view)));

// Called when the active output folder changes, so per-root GBIF state refreshes.
function onRootChanged() {
  if (GbifPage.isMounted()) GbifPage.refresh();
  ReferencesPage.refresh();
}

// ══════════════════════════════════════════════════════════
//  GBIF browser page
//  Ported from IRIS_Electron/src/renderer/js/pages/gbif.js, rewired to this
//  app: window.api.gbif.*, the global `state.rootDir` library scope, toast(),
//  and the existing lightbox. The browser-session download mechanism (inline
//  same-origin fetch + attachment capture + UA fallback) is preserved intact.
// ══════════════════════════════════════════════════════════
// Same prompt the New species button uses when no output folder is set.
function promptForOutputRoot() {
  alert("Please set an output folder in Settings first.");
  document.getElementById("settings-btn").click();
}

const GbifPage = (function () {
  const HOME = "https://www.gbif.org/occurrence/search?occurrenceStatus=present&view=GALLERY&basisOfRecord=PRESERVED_SPECIMEN&mediaType=StillImage";
  const BULK_CONCURRENCY = 16; // parallel image-download workers

  // Same-origin fetch run INSIDE the hidden webview once it has navigated to the
  // image URL — returns a data: URL of the original bytes (from cache, no re-hit).
  const FETCH_SNIPPET = `(async () => {
    const r = await fetch(location.href, { credentials: 'include' });
    if (!r.ok) throw new Error('http ' + r.status);
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (ct.startsWith('text/') || ct.includes('html') || ct.includes('json')) throw new Error('not-an-image:' + ct);
    const b = await r.blob();
    return await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(fr.error || new Error('read failed'));
      fr.readAsDataURL(b);
    });
  })()`;

  const MAX_THUMBS = 200;       // thumbnails drawn in the selection tray
  const MAX_IDS_PER_CALL = 5000; // library rows per gbif.setHidden request

  const g = {
    container: null, view: null, mounted: false, busy: false,
    currentId: null, onSearch: false, bookmarks: [], menuOpen: false,
    bulk: { running: false, cancel: false }, prompting: false,
    // The selection: library rows of state.rootDir that are in no species
    // project, were not removed from it, and whose file can go into one (not a
    // GIF, not missing). `seq` drops stale loads; `hiding` holds rows whose
    // removal is still being saved.
    tray: { rows: [], seq: 0, hiding: new Set() },
  };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // Plain-Chrome UA (default Electron UA with Electron/IRIS tokens stripped),
  // used ONLY as a per-image fallback when a host rejects the Electron UA.
  const CLEAN_UA = navigator.userAgent.replace(/\s*(?:Electron|IRIS)\/\S+/gi, "").replace(/\s{2,}/g, " ").trim();

  // Images served with Content-Disposition: attachment become browser DOWNLOADS.
  // The main process captures those silently and pushes the bytes here, keyed by
  // URL, where the waiting downloadViaWebview resolves.
  const pendingDownloads = new Map(); // imageUrl → resolve(dataUrl | null)
  let downloadListenerReady = false;
  function ensureDownloadListener() {
    if (downloadListenerReady) return;
    downloadListenerReady = true;
    window.api.gbif.onDownload((data) => {
      let key = pendingDownloads.has(data.url) ? data.url
        : (Array.isArray(data.chain) ? data.chain.find(u => pendingDownloads.has(u)) : null);
      if (!key) return;
      const resolve = pendingDownloads.get(key);
      pendingDownloads.delete(key);
      resolve(data.ok && data.dataBase64 ? `data:image/jpeg;base64,${data.dataBase64}` : null);
    });
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({
      "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;",
    }[c]));
  }

  function parseId(url) {
    if (!url) return null;
    let m = String(url).match(/occurrence\/(\d+)/);
    if (m) return m[1];
    m = String(url).match(/[?&]entity=o_(\d+)/);
    if (m) return m[1];
    return null;
  }

  function setStatus(msg) {
    const el = g.container && g.container.querySelector("#gbif-status");
    if (el) el.textContent = msg || "";
  }

  function updateActionButtons() {
    const c = g.container;
    if (!c) return;
    const noRoot = !state.rootDir;
    const busy = g.busy || g.bulk.running;

    const add = c.querySelector("#gbif-add");
    if (add) {
      const onSpecimen = !!g.currentId;
      add.disabled = busy || !onSpecimen || noRoot;
      add.textContent = onSpecimen ? `＋ Add GBIF ${g.currentId} to Library` : "＋ Add to Library";
      add.title = noRoot ? "Please set an output folder in Settings first."
        : onSpecimen ? "" : "Open a specimen occurrence first — click an image on GBIF.";
      add.classList.toggle("ready", onSpecimen && !busy && !noRoot);
    }
    const all = c.querySelector("#gbif-import");
    if (all) {
      all.disabled = busy || !g.onSearch || noRoot;
      all.title = noRoot ? "Please set an output folder in Settings first."
        : g.onSearch ? "Import images from this search (all up to 500, or a random subset)"
        : "Open a GBIF search (gallery) first.";
    }
    const n = g.tray.rows.length;
    const clear = c.querySelector("#gbif-tray-clear");
    if (clear) clear.disabled = !n;
    const create = c.querySelector("#gbif-tray-create");
    if (create) {
      create.disabled = busy || noRoot || !n;
      create.classList.toggle("ready", n > 0 && !busy && !noRoot);
    }
  }

  function onNav(url) {
    const u = url || (viewURL()) || "";
    g.currentId = parseId(u);
    g.onSearch = /\/occurrence\/search/.test(u) || /\/occurrence\/gallery/.test(u);
    const bar = g.container && g.container.querySelector("#gbif-url");
    if (bar && document.activeElement !== bar) bar.value = u;
    updateActionButtons();
  }

  // Download an image THROUGH THE BROWSER: a hidden webview (shared session)
  // navigates to the image URL, then a same-origin fetch reads the bytes.
  function downloadViaWebview(imageUrl, opts = {}) {
    return new Promise((resolve, reject) => {
      const fw = document.createElement("webview");
      fw.setAttribute("partition", "persist:gbif"); // share cookies/clearance with the browse view
      if (opts.userAgent) fw.setAttribute("useragent", opts.userAgent);
      fw.className = "gbif-fetch-view";
      let settled = false;
      const finish = (fn, arg) => {
        if (settled) return; settled = true;
        clearTimeout(timer);
        pendingDownloads.delete(imageUrl);
        try { fw.remove(); } catch (_) {}
        fn(arg);
      };
      const timer = setTimeout(() => finish(reject, new Error("Timed out downloading the image.")), 60000);

      // Attachment case: navigation becomes a download; main captures the bytes.
      pendingDownloads.set(imageUrl, (dataUrl) => {
        if (dataUrl) finish(resolve, dataUrl);
        else finish(reject, new Error("The image could not be downloaded."));
      });

      // Inline case: the image renders → same-origin fetch reads the bytes.
      fw.addEventListener("did-finish-load", async () => {
        try {
          const dataUrl = await fw.executeJavaScript(FETCH_SNIPPET, true);
          finish(resolve, dataUrl);
        } catch (e) {
          finish(reject, new Error("Could not read a valid image (" + (e && e.message || e) + ")."));
        }
      });
      fw.addEventListener("did-fail-load", (e) => {
        // errorCode -3 (ERR_ABORTED) == navigation turned into a download; wait
        // for the capture event. Other main-frame errors are real failures.
        if (e.isMainFrame && e.errorCode !== -3) {
          finish(reject, new Error("The image failed to load in the browser (code " + e.errorCode + ")."));
        }
      });
      document.body.appendChild(fw);
      fw.src = imageUrl;
    });
  }

  // Present the DEFAULT (Electron) UA first; only if that fails retry the same
  // image once as plain Chrome (some hosts 403 the "Electron" UA).
  async function fetchImageBytes(imageUrl) {
    try {
      return await downloadViaWebview(imageUrl);
    } catch (_) {
      if (!CLEAN_UA || CLEAN_UA === navigator.userAgent) throw _;
      return await downloadViaWebview(imageUrl, { userAgent: CLEAN_UA });
    }
  }

  async function addToLibrary() {
    if (g.busy) return;
    if (!state.rootDir) { promptForOutputRoot(); return; }
    const id = parseId(viewURL());
    if (!id) {
      toast("Open a specimen occurrence on GBIF (click an image), then Add.", "error");
      return;
    }
    const root = state.rootDir;
    g.busy = true; updateActionButtons();
    try {
      setStatus(`Looking up GBIF ${id}…`);
      const meta = await window.api.gbif.getOccurrence(root, id);
      if (meta.duplicate) {
        // Adding an image that was removed from the selection puts it back.
        const back = await removedFromTray(root, [id]);
        await returnToTray(root, back);
        toast(back.length ? `GBIF ${id} is already in this library. It is back in the selection.`
          : `GBIF ${id} is already in this library.`);
        if (back.length) loadTray();
        return;
      }
      if (!meta.has_image || !meta.image_url) {
        toast("This GBIF occurrence has no downloadable image.", "error"); return;
      }
      setStatus("Downloading image via the browser…");
      await window.api.gbif.setCapture(true);
      let dataUrl;
      try { dataUrl = await fetchImageBytes(meta.image_url); }
      finally { window.api.gbif.setCapture(false); }
      setStatus("Saving to the library…");
      const row = await window.api.gbif.saveImport(state.rootDir, id, dataUrl);
      const name = row.scientific_name || meta.scientific_name || "specimen";
      toast(`Added GBIF ${id} — ${name} — to the library.`);
      loadTray();
    } catch (err) {
      toast(err.message || "Import failed.", "error");
    } finally {
      g.busy = false; setStatus(""); updateActionButtons();
    }
  }

  // --- bulk import: download images from the current search ----------------
  function sample(arr, n) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, Math.max(0, Math.min(n, a.length)));
  }

  async function importFromSearch() {
    if (g.busy || g.bulk.running) return;
    if (!state.rootDir) { promptForOutputRoot(); return; }
    const url = viewURL();
    if (!/\/occurrence\/(search|gallery)/.test(url || "")) {
      toast("Open a GBIF search (gallery) first.", "error"); return;
    }
    const root = state.rootDir;
    g.busy = true; updateActionButtons(); setStatus("Enumerating search results…");
    let res, restorable = [];
    try {
      res = await window.api.gbif.enumerateSearch(root, url);
      const already = (res.occurrences || []).filter(o => o.already_imported).map(o => o.gbif_id);
      if (already.length) {
        try { restorable = await removedFromTray(root, already); } catch (_) { restorable = []; }
      }
    } catch (err) {
      toast(err.message || "Could not read the search.", "error");
      return;
    } finally {
      g.busy = false; setStatus(""); updateActionButtons();
    }

    const occ = res.occurrences || [];
    if (!occ.length) { toast("No images found for this search.", "error"); return; }
    const pending = occ.filter(o => !o.already_imported);
    const alreadyIds = occ.filter(o => o.already_imported).map(o => o.gbif_id);

    const choice = await promptImport({
      total: res.total, found: occ.length, pending: pending.length,
      already: alreadyIds.length, alreadyIds, capped: res.capped, restorable: restorable.length,
    });
    if (!choice) return;
    if (choice.mode === "restore" || choice.restore) {
      try {
        await returnToTray(root, restorable);
        toast(`Put ${restorable.length} image${restorable.length === 1 ? "" : "s"} back in the selection.`);
      } catch (err) {
        if (state.rootDir === root) toast(`Could not change the selection: ${err.message}`, "error");
      }
      loadTray();
      // The download below saves into state.rootDir, so stop if it changed meanwhile.
      if (choice.mode === "restore" || state.rootDir !== root) return;
    }
    const items = choice.mode === "subset" ? sample(pending, choice.n) : pending;
    if (!items.length) { toast("Nothing new to import."); return; }
    runBulk(items);
  }

  function modalRoot() {
    let el = document.getElementById("modal-root");
    if (!el) { el = document.createElement("div"); el.id = "modal-root"; document.body.appendChild(el); }
    return el;
  }

  function promptImport(info) {
    return new Promise((resolve) => {
      g.prompting = true;
      const rootEl = modalRoot();
      const maxN = Math.max(1, info.pending);
      const defN = Math.min(20, maxN);
      const noPending = info.pending === 0;
      const already = info.already ? ` <span class="muted">(${info.already} already imported)</span>` : "";
      const capNote = info.capped
        ? `<p class="muted small">Your search matches ${Number(info.total).toLocaleString()} imaged records — capped at the first ${info.found}. Narrow the search to reach the rest.</p>`
        : "";
      const dupIds = info.alreadyIds || [];
      const dupBlock = dupIds.length ? `
        <div class="gbif-dups">
          <div class="gbif-dups-head">${dupIds.length} already in this library — these will be skipped (not re-downloaded):</div>
          <div class="gbif-dups-ids">${dupIds.map(id => `<span class="dup-id">${esc(id)}</span>`).join("")}</div>
        </div>` : "";
      // Images removed from the selection earlier come back only when the user
      // asks: with new images to download, through this box (unchecked, so a
      // download never undoes a removal); with none, through the only action
      // button.
      const restoreBox = info.restorable && !noPending ? `
        <p><label class="settings-check"><input type="checkbox" id="gbif-restore" />
          Also put the ${info.restorable} image(s) removed earlier back in the selection (nothing is downloaded)</label></p>` : "";
      const onKey = (e) => { if (e.key === "Escape") done(null); };
      const done = (v) => { g.prompting = false; document.removeEventListener("keydown", onKey); rootEl.innerHTML = ""; resolve(v); };

      rootEl.innerHTML = `
        <div class="modal-backdrop gbif-modal-backdrop" data-backdrop>
          <div class="modal-card" role="dialog" aria-modal="true">
            <div class="modal-title">Import from GBIF search</div>
            <div class="modal-body">
              <p class="gbif-advisory">Specimen summaries of more than 500 images may not perform well.
                Please narrow your search or use the download-subset option below.
                <strong>500 images is the maximum per import.</strong></p>
              <p>Found <strong>${info.found}</strong> imaged specimen(s)${already}.</p>
              ${capNote}
              ${dupBlock}
              ${restoreBox}
              ${noPending ? '<p class="muted">All of these are already imported into this library — nothing new to download.</p>' : `
              <div class="gbif-subset-row">
                <label>Random subset of
                  <input type="number" id="gbif-subset-n" min="1" max="${maxN}" value="${defN}" />
                  of ${info.pending} new image(s)
                </label>
              </div>`}
            </div>
            <div class="modal-actions">
              <button class="btn ghost sm" data-act="cancel">Cancel</button>
              ${info.restorable && noPending ? `<button class="btn sm" data-act="restore" title="These were removed from the selection earlier. Nothing is downloaded.">Put ${info.restorable} back in the selection</button>` : ""}
              ${noPending ? "" : `<button class="btn ghost sm" data-act="subset">Download subset</button>`}
              ${noPending ? "" : `<button class="btn sm" data-act="all">Download all ${info.pending}</button>`}
            </div>
          </div>
        </div>`;

      const q = (s) => rootEl.querySelector(s);
      const bd = q("[data-backdrop]");
      bd.addEventListener("click", (e) => { if (e.target === bd) done(null); });
      const cancel = q('[data-act="cancel"]'); if (cancel) cancel.addEventListener("click", () => done(null));
      const restoreToo = () => { const box = q("#gbif-restore"); return !!(box && box.checked); };
      const allBtn = q('[data-act="all"]'); if (allBtn) allBtn.addEventListener("click", () => done({ mode: "all", restore: restoreToo() }));
      const restoreBtn = q('[data-act="restore"]'); if (restoreBtn) restoreBtn.addEventListener("click", () => done({ mode: "restore" }));
      const subBtn = q('[data-act="subset"]');
      if (subBtn) subBtn.addEventListener("click", () => {
        const inp = q("#gbif-subset-n");
        let n = parseInt(inp && inp.value, 10);
        if (!Number.isFinite(n) || n < 1) n = defN;
        done({ mode: "subset", n: Math.min(n, maxN), restore: restoreToo() });
      });
      document.addEventListener("keydown", onKey);
    });
  }

  // Download + save in parallel with a bounded worker pool (up to 16 at once).
  async function runBulk(items) {
    g.bulk = { running: true, cancel: false };
    showBulk();
    updateActionButtons();
    await window.api.gbif.setCapture(true);
    const total = items.length;
    let cursor = 0, completed = 0, ok = 0, skip = 0, fail = 0;
    updateBulk(0, total, { ok, skip, fail });

    const worker = async (workerIdx) => {
      await sleep(workerIdx * 80); // small startup stagger
      while (!g.bulk.cancel) {
        const i = cursor++;
        if (i >= total) break;
        const it = items[i];
        try {
          const dataUrl = await fetchImageBytes(it.image_url);
          const row = await window.api.gbif.saveImport(state.rootDir, it.gbif_id, dataUrl);
          if (row && row.duplicate) skip++; else ok++;
        } catch (_) {
          fail++;
        }
        completed++;
        updateBulk(completed, total, { ok, skip, fail });
      }
    };

    const n = Math.min(BULK_CONCURRENCY, total);
    await Promise.all(Array.from({ length: n }, (_, k) => worker(k)));
    window.api.gbif.setCapture(false);

    const cancelled = g.bulk.cancel;
    g.bulk = { running: false, cancel: false };
    hideBulk();
    updateActionButtons();
    toast(
      `Import ${cancelled ? "cancelled" : "complete"}: ${ok} added` +
      `${skip ? `, ${skip} skipped` : ""}${fail ? `, ${fail} failed` : ""}.`,
      (fail && !ok) ? "error" : undefined
    );
    loadTray();
  }

  function showBulk() {
    const c = g.container; if (!c) return;
    const p = c.querySelector("#gbif-progress");
    if (p) p.hidden = false;
    const btn = c.querySelector("#gbif-progress-cancel");
    if (btn) { btn.disabled = false; btn.textContent = "Cancel"; }
    const fill = c.querySelector("#gbif-progress-fill");
    if (fill) fill.style.width = "0%";
  }
  function hideBulk() {
    const p = g.container && g.container.querySelector("#gbif-progress");
    if (p) p.hidden = true;
  }
  function updateBulk(completed, total, tally) {
    const c = g.container; if (!c) return;
    const pct = total ? Math.round(completed / total * 100) : 0;
    const fill = c.querySelector("#gbif-progress-fill");
    const text = c.querySelector("#gbif-progress-text");
    const sub = c.querySelector("#gbif-progress-sub");
    if (fill) fill.style.width = `${pct}%`;
    if (text) text.textContent = `Importing ${completed} of ${total}…`;
    if (sub) sub.textContent =
      `${tally.ok} added${tally.skip ? `, ${tally.skip} skipped` : ""}` +
      `${tally.fail ? `, ${tally.fail} failed` : ""} · up to ${Math.min(BULK_CONCURRENCY, total)} at once`;
  }

  // --- selection tray: library images not yet in a species project --------
  // Removing an image from the selection only marks its library row hidden
  // (gbif.setHidden). Nothing is deleted: the image and its citation stay in
  // References.
  async function loadTray() {
    const root = state.rootDir;
    const seq = ++g.tray.seq;
    let rows = [];
    if (root) {
      try { rows = await window.api.gbif.list(root); }
      catch (err) {
        // Silent after sign-out or a folder change (reset() or a newer load).
        if (seq === g.tray.seq && state.rootDir === root) toast(`Could not load the GBIF selection: ${err.message}`, "error");
        rows = [];
      }
    }
    if (seq !== g.tray.seq || state.rootDir !== root) return;
    g.tray.rows = rows.filter(row => row.file_path && row.usable && !row.hidden
      && !(row.species || []).length && !g.tray.hiding.has(row.id));
    renderTray();
  }

  function renderTray() {
    const c = g.container;
    if (!c) return;
    const rows = g.tray.rows;
    // Shown even when empty, so the selection and Create can be found before
    // the first image is added.
    c.querySelector("#gbif-tray").hidden = !state.rootDir;
    c.querySelector("#gbif-tray-count").textContent = `${rows.length} selected`;
    const tip = "Remove from the selection. The image stays in References, where you can add it back or delete it.";
    c.querySelector("#gbif-strip").innerHTML = rows.slice(0, MAX_THUMBS).map(row => `
      <div class="gbif-thumb" title="${esc(`${row.scientific_name ? row.scientific_name + " — " : ""}GBIF ${row.gbif_id}`)}">
        <img src="${esc(fileUri(row.file_path))}" alt="" loading="lazy" />
        <button class="gbif-thumb-del" data-tray-remove="${row.id}" title="${tip}" aria-label="Remove GBIF ${esc(row.gbif_id)} from the selection">×</button>
      </div>`).join("")
      + (rows.length > MAX_THUMBS ? `<div class="gbif-more mono small">+${rows.length - MAX_THUMBS} more</div>` : "");
    updateActionButtons();
  }

  async function hideFromTray(ids) {
    const root = state.rootDir;
    if (!root || !ids.length) return;
    ids.forEach(id => g.tray.hiding.add(id));
    g.tray.rows = g.tray.rows.filter(row => !g.tray.hiding.has(row.id));
    renderTray();
    try {
      for (let i = 0; i < ids.length; i += MAX_IDS_PER_CALL) {
        await window.api.gbif.setHidden(root, ids.slice(i, i + MAX_IDS_PER_CALL), true);
      }
    } catch (err) {
      if (state.rootDir === root) toast(`Could not change the selection: ${err.message}`, "error");
    } finally {
      ids.forEach(id => g.tray.hiding.delete(id));
    }
    await loadTray(); // also brings back rows whose removal failed
  }

  // The library rows of root with these GBIF ids that were removed from the
  // selection and are in no species project, as row ids.
  async function removedFromTray(root, gbifIds) {
    const want = new Set(gbifIds.map(String));
    return (await window.api.gbif.list(root))
      .filter(row => row.hidden && row.file_path && row.usable && !(row.species || []).length && want.has(String(row.gbif_id)))
      .map(row => row.id);
  }

  // Puts library rows of root back in the selection.
  async function returnToTray(root, ids) {
    for (let i = 0; i < ids.length; i += MAX_IDS_PER_CALL) {
      await window.api.gbif.setHidden(root, ids.slice(i, i + MAX_IDS_PER_CALL), false);
    }
  }

  function clearTray() {
    const n = g.tray.rows.length;
    if (!n) return;
    const ask = n === 1
      ? "Remove the image from the selection? It stays in References, where you can add it back or delete it."
      : `Remove all ${n} images from the selection? They stay in References, where you can add them back or delete them.`;
    if (!confirm(ask)) return;
    hideFromTray(g.tray.rows.map(row => row.id));
  }

  // --- "Create species project…" from the selection -------------------------
  // The most common genus + species (the first two words of the scientific
  // name) among the rows, as the suggested species name.
  function suggestName(rows) {
    const counts = new Map();
    for (const row of rows) {
      const t = String(row.scientific_name || "").trim().split(/\s+/).slice(0, 2).join(" ");
      if (t) counts.set(t, (counts.get(t) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0])[0] || "";
  }

  // Asks for the species name, then copies the selected library images into a
  // new species project in state.rootDir (gbif.createProject). Its own errors
  // (name taken or invalid, nothing copyable) show in the dialog, which stays
  // open. While the dialog is open or the request runs, isBusy() blocks sign-out.
  function promptCreateProject() {
    const root = state.rootDir;
    const rows = g.tray.rows.slice();
    if (!root || !rows.length || g.busy || g.bulk.running || g.prompting) return;
    const n = rows.length;
    let ids = rows.map(row => row.id);
    g.prompting = true;
    const rootEl = modalRoot();
    rootEl.innerHTML = `
      <div class="modal-backdrop gbif-modal-backdrop" data-backdrop>
        <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="gbif-project-title">
          <div class="modal-title" id="gbif-project-title">Create species project</div>
          <div class="modal-body">
            ${n > 500 ? `<p class="gbif-advisory">Specimen summaries of more than 500 images may not perform well.
              Consider removing some images from the selection first.</p>` : ""}
            <label class="field-label" for="gbif-project-name">Species name</label>
            <input class="input" id="gbif-project-name" type="text" autocomplete="off" placeholder="e.g. Carissa spinarum" value="${esc(suggestName(rows))}" />
            <p id="gbif-project-count">${n} GBIF image(s) from your library will be copied into the new project. Label transcription with Gemini starts automatically.</p>
            <div class="gbif-modal-error" id="gbif-project-error" hidden></div>
          </div>
          <div class="modal-actions">
            <button class="btn ghost sm" data-act="cancel">Cancel</button>
            <button class="btn sm" data-act="create">Create &amp; transcribe</button>
          </div>
        </div>
      </div>`;

    const q = (s) => rootEl.querySelector(s);
    const input = q("#gbif-project-name");
    const createBtn = q('[data-act="create"]');
    const cancelBtn = q('[data-act="cancel"]');
    const errorEl = q("#gbif-project-error");
    let running = false;
    const showError = (msg) => { errorEl.textContent = msg || ""; errorEl.hidden = !msg; };
    const setRunning = (on) => {
      running = on;
      g.busy = on;
      input.disabled = createBtn.disabled = cancelBtn.disabled = on;
      createBtn.textContent = on ? "Creating…" : "Create & transcribe";
      updateActionButtons();
    };
    const onKey = (e) => { if (e.key === "Escape" && !running) close(); };
    const close = () => {
      g.prompting = false;
      document.removeEventListener("keydown", onKey);
      rootEl.innerHTML = "";
      updateActionButtons();
    };
    const submit = async () => {
      if (running) return;
      const name = input.value.trim();
      if (!name) { showError("Please enter a species name."); input.focus(); return; }
      showError("");
      setRunning(true);
      let res;
      try {
        res = await window.api.gbif.createProject(root, name, ids);
      } catch (err) {
        const msg = err.message || "The species project could not be created.";
        showError(msg);
        // The tray behind drops rows whose files are gone or that Create left
        // out for their bytes. The dialog follows it (only ever dropping rows)
        // and stays busy meanwhile, so it cannot be sent twice.
        try { await loadTray(); } catch (_) { /* the tray keeps its rows */ }
        setRunning(false);
        const still = new Set(g.tray.rows.map(row => row.id));
        ids = ids.filter(id => still.has(id));
        if (!ids.length) { close(); toast(msg, "error"); return; }
        q("#gbif-project-count").textContent = `${ids.length} GBIF image(s) from your library will be copied into the new project. Label transcription with Gemini starts automatically.`;
        input.focus();
        return;
      }
      close();
      await projectCreated(root, res); // clears g.busy once transcription has started
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); submit(); }
    });
    createBtn.addEventListener("click", submit);
    cancelBtn.addEventListener("click", () => { if (!running) close(); });
    const bd = q("[data-backdrop]");
    // The second click of a double click on "Create species project…" lands
    // on the backdrop, so backdrop clicks that are part of a multi-click do not
    // close the dialog (e.detail follows the user's OS double-click setting).
    bd.addEventListener("click", (e) => { if (e.target === bd && !running && e.detail < 2) close(); });
    document.addEventListener("keydown", onKey);
    updateActionButtons();
    setTimeout(() => { input.focus(); input.select(); }, 50);
  }

  // After gbif.createProject: list and open the new species on the Species tab,
  // then transcribe its labels. The project is in state.rootDir, which is
  // already loaded. A failed or key-less run keeps the species and its images
  // (transcribePending runs with cleanupOnFail: false), and the species page
  // then offers to transcribe them again.
  async function projectCreated(root, res) {
    let run = null;
    try {
      loadTray();
      const notes = [];
      const missing = res.missing || [];
      if (missing.length) {
        notes.push(`${missing.length} image${missing.length === 1 ? "" : "s"} could not be copied: ${missing[0].reason}`);
      }
      notes.push(...(res.warnings || []));
      const made = `Created "${res.displayName}" with ${res.copied} image${res.copied === 1 ? "" : "s"}.`;
      if (state.rootDir !== root) { // another folder was opened meanwhile
        toast(`${made} It is in ${root}. ${notes.join(" ")}`.trim());
        return;
      }

      let sp = state.species.find(s => s.name === res.folderName);
      if (!sp) {
        sp = { name: res.folderName, displayName: res.displayName, hasSummary: false, specimenCount: 0 };
        state.species.push(sp);
        state.species.sort((a, b) => a.name.localeCompare(b.name));
      }
      els.searchInput.value = "";
      state.filtered = state.species;
      renderSpeciesList();
      updateStats();
      showTab("species");
      await selectSpecies(sp);

      if (notes.length) toast(`${made} ${notes.join(" ")}`, (res.warnings || []).length ? "error" : undefined);
      // Disables Add images at once, so signOutBlocker() covers the run.
      if (state.rootDir === root) run = transcribePending(root, res.folderName);
    } finally {
      g.busy = false;
      updateActionButtons();
    }
    await run;
  }

  // --- bookmarks (saved GBIF searches) -------------------------------------
  async function loadBookmarks() {
    if (!state.rootDir) { g.bookmarks = []; renderBookmarksMenu(); return; }
    try { g.bookmarks = await window.api.gbif.bookmarks(state.rootDir); }
    catch (_) { g.bookmarks = []; }
    renderBookmarksMenu();
  }

  function renderBookmarksMenu() {
    const menu = g.container && g.container.querySelector("#gbif-bm-menu");
    if (!menu) return;
    const bms = g.bookmarks;
    menu.innerHTML = bms.length
      ? bms.map(b => `
          <div class="split-menu-item" data-bm-url="${esc(b.url)}" title="${esc(b.url)}">
            <span class="bm-label">${esc(b.label || b.url)}</span>
            <button class="bm-del" data-bm-del="${b.id}" title="Remove bookmark">✕</button>
          </div>`).join("")
      : '<div class="split-menu-empty">No saved searches yet.</div>';
    menu.querySelectorAll("[data-bm-url]").forEach(el => el.addEventListener("click", (e) => {
      if (e.target.closest("[data-bm-del]")) return;
      g.view.loadURL(el.dataset.bmUrl);
      toggleMenu(false);
    }));
    menu.querySelectorAll("[data-bm-del]").forEach(b => b.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await window.api.gbif.removeBookmark(Number(b.dataset.bmDel));
        await loadBookmarks();
      } catch (err) { toast(err.message, "error"); }
    }));
  }

  async function bookmarkCurrent() {
    if (!state.rootDir) { promptForOutputRoot(); return; }
    const url = viewURL();
    if (!url || !/^https?:/i.test(url)) { toast("Browse GBIF first, then bookmark.", "error"); return; }
    try {
      const bm = await window.api.gbif.bookmark(state.rootDir, url);
      await loadBookmarks();
      toast(bm.duplicate ? "Already bookmarked." : "Search bookmarked.");
    } catch (err) { toast(err.message, "error"); }
  }

  function toggleMenu(open) {
    const menu = g.container && g.container.querySelector("#gbif-bm-menu");
    if (!menu) return;
    g.menuOpen = open == null ? !g.menuOpen : open;
    menu.hidden = !g.menuOpen;
    if (g.menuOpen) document.addEventListener("mousedown", onDocClick);
    else document.removeEventListener("mousedown", onDocClick);
  }
  function onDocClick(e) {
    const split = g.container && g.container.querySelector("#gbif-bm");
    if (split && split.contains(e.target)) return;
    toggleMenu(false);
  }

  function wire() {
    const c = g.container;
    const view = c.querySelector("#gbif-view");
    g.view = view;

    c.querySelector("#gbif-back").addEventListener("click", () => { if (viewCan("canGoBack")) view.goBack(); });
    c.querySelector("#gbif-fwd").addEventListener("click", () => { if (viewCan("canGoForward")) view.goForward(); });
    c.querySelector("#gbif-reload").addEventListener("click", () => view.reload());
    c.querySelector("#gbif-home").addEventListener("click", () => view.loadURL(HOME));
    c.querySelector("#gbif-add").addEventListener("click", addToLibrary);
    c.querySelector("#gbif-import").addEventListener("click", importFromSearch);
    c.querySelector("#gbif-progress-cancel").addEventListener("click", () => {
      g.bulk.cancel = true;
      const btn = c.querySelector("#gbif-progress-cancel");
      if (btn) { btn.disabled = true; btn.textContent = "Cancelling…"; }
    });
    c.querySelector("#gbif-bm-add").addEventListener("click", bookmarkCurrent);
    c.querySelector("#gbif-bm-toggle").addEventListener("click", () => toggleMenu());

    const strip = c.querySelector("#gbif-strip");
    strip.addEventListener("click", (e) => {
      const b = e.target.closest("[data-tray-remove]");
      if (b) hideFromTray([Number(b.dataset.trayRemove)]);
    });
    // A thumbnail whose file is gone shows a plain placeholder. Inline onerror
    // handlers are blocked by the page CSP, and error events do not bubble.
    strip.addEventListener("error", (e) => {
      if (e.target.tagName === "IMG") e.target.parentElement.classList.add("img-error");
    }, true);
    c.querySelector("#gbif-tray-clear").addEventListener("click", clearTray);
    c.querySelector("#gbif-tray-create").addEventListener("click", promptCreateProject);

    const url = c.querySelector("#gbif-url");
    url.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      let v = url.value.trim();
      if (!v) return;
      if (/^\d+$/.test(v)) v = `https://www.gbif.org/occurrence/${v}`;
      else if (!/^https?:\/\//i.test(v)) v = `https://www.gbif.org/occurrence/search?q=${encodeURIComponent(v)}`;
      view.loadURL(v);
    });

    view.addEventListener("did-navigate", (e) => onNav(e.url));
    view.addEventListener("did-navigate-in-page", (e) => onNav(e.url));
    view.addEventListener("did-stop-loading", () => onNav(view.getURL()));
    view.addEventListener("page-title-updated", () => onNav(view.getURL()));
  }

  function mount() {
    if (g.mounted) return;
    g.container = document.getElementById("gbif-panel");
    ensureDownloadListener();

    g.container.innerHTML = `
      <div class="page-toolbar gbif-toolbar">
        <div class="page-head"><span class="page-label">GBIF</span><span class="page-meta">Browse gbif.org · import specimens</span></div>
        <div class="spacer"></div>
        <div class="split-btn" id="gbif-bm">
          <button class="btn ghost sm split-main" id="gbif-bm-add" title="Save the current GBIF search">☆ Bookmark this Search</button>
          <button class="btn ghost sm split-caret" id="gbif-bm-toggle" title="Saved searches" aria-label="Saved searches">▾</button>
          <div class="split-menu" id="gbif-bm-menu" hidden></div>
        </div>
        <button class="btn ghost" id="gbif-import" disabled>⤓ Import…</button>
        <button class="btn" id="gbif-add" disabled>＋ Add to Library</button>
      </div>
      <div class="gbif-chrome">
        <div class="gbif-nav">
          <button class="btn ghost sm gbif-nav-btn" id="gbif-back" title="Back">‹</button>
          <button class="btn ghost sm gbif-nav-btn" id="gbif-fwd" title="Forward">›</button>
          <button class="btn ghost sm gbif-nav-btn" id="gbif-reload" title="Reload">⟳</button>
          <button class="btn ghost sm gbif-nav-btn" id="gbif-home" title="GBIF specimen gallery">⌂</button>
        </div>
        <input class="input sm gbif-urlbar" id="gbif-url" placeholder="Search GBIF, or paste an occurrence URL / ID…" />
        <span class="gbif-status mono small" id="gbif-status"></span>
      </div>
      <div class="page-body gbif-body">
        <webview id="gbif-view" class="gbif-view" src="${esc(HOME)}" partition="persist:gbif" allowpopups></webview>
        <div class="gbif-progress" id="gbif-progress" hidden>
          <div class="gbif-progress-head">
            <span id="gbif-progress-text">Importing…</span>
            <button class="btn ghost sm" id="gbif-progress-cancel">Cancel</button>
          </div>
          <div class="gbif-progress-track"><div class="gbif-progress-fill" id="gbif-progress-fill"></div></div>
          <div class="gbif-progress-sub mono small" id="gbif-progress-sub"></div>
        </div>
      </div>
      <div class="gbif-tray" id="gbif-tray" hidden>
        <div class="gbif-tray-head">
          <span class="page-label">Selection</span>
          <span class="mono small" id="gbif-tray-count">0 selected</span>
          <span class="page-meta">Library images not yet in a species project</span>
          <div class="spacer"></div>
          <button class="btn ghost sm" id="gbif-tray-clear" title="Remove all images from the selection. They stay in References.">Clear</button>
          <button class="btn sm" id="gbif-tray-create" disabled title="Copy the selected images into a new species project and transcribe their labels">Create species project…</button>
        </div>
        <div class="gbif-strip" id="gbif-strip"></div>
      </div>
    `;
    wire();
    g.mounted = true;
    updateActionButtons();
    loadBookmarks();
  }

  // The webview throws on getURL()/canGoBack() until its first dom-ready.
  function viewURL() { try { return g.view ? g.view.getURL() : ""; } catch (_) { return ""; } }
  function viewCan(fn) { try { return !!(g.view && g.view[fn]()); } catch (_) { return false; } }

  // Shown on tab activation: mount once, then refresh per-root state.
  function show() { mount(); refresh(); }
  function refresh() { if (!g.mounted) return; onNav(viewURL()); loadBookmarks(); loadTray(); }
  // Sign-out: drop the previous account's selection and its thumbnails. The
  // webview persists across sessions.
  function reset() {
    g.tray.seq++; // a load still in flight is ignored
    g.tray.rows = [];
    g.tray.hiding.clear();
    renderTray();
  }

  return {
    show, refresh, reset,
    isMounted: () => g.mounted,
    isBusy: () => g.busy || g.bulk.running || g.prompting,
  };
})();

// ══════════════════════════════════════════════════════════
//  References page
//  Ported from IRIS_Electron/src/renderer/js/pages/references.js, rewired to
//  window.api.gbif + gbif_sources rows + local file thumbnails + the app's
//  lightbox. CSV exports the stored GBIF fields (no separate Library items).
// ══════════════════════════════════════════════════════════
const ReferencesPage = (function () {
  const r = { container: null, rows: [], seq: 0 };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({
      "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;",
    }[c]));
  }
  function fmtDate(s) { return s ? String(s).replace("T", " ").replace(/\.\d+Z?$/, "").replace("Z", " UTC") : "—"; }
  // The display name of species folder `name`.
  function speciesLabel(name) {
    const sp = state.species.find(s => s.name === name);
    return sp ? sp.displayName : String(name).replace(/_/g, " ");
  }
  // `the species "A" uses` or `the species "A" and "B" use`, from folder names.
  function speciesUse(names) {
    const q = names.map(n => `"${speciesLabel(n)}"`);
    const list = q.length > 1 ? `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}` : q[0];
    return `the species ${list} ${q.length > 1 ? "use" : "uses"}`;
  }

  // The Remove question for `row`. A row whose image is in a species project
  // keeps its citation: only its library file is deleted (gbif-service remove()).
  function removeQuestion(row) {
    const sp = row.species || [];
    if (!sp.length) return `Remove the GBIF ${row.gbif_id} reference?` +
      (row.file_path ? " This also deletes the downloaded image from the library folder, unless another library entry uses it." : "");
    const many = sp.length > 1;
    return `Delete the downloaded image of GBIF ${row.gbif_id} from the library folder?\n\n` +
      `The reference and its citation stay in References, because ${speciesUse(sp)} this image. ` +
      `The ${many ? "copies" : "copy"} inside ${many ? "those species are" : "that species is"} not deleted.`;
  }

  // Loads the rows of state.rootDir. Returns false, leaving r.rows alone, when
  // a newer load, a folder change or a sign-out (reset) came in meanwhile.
  async function load() {
    const root = state.rootDir;
    const seq = ++r.seq;
    let rows = [];
    if (root) {
      try { rows = await window.api.gbif.list(root); }
      catch (err) {
        if (seq === r.seq && state.rootDir === root) toast(`Could not load references: ${err.message}`, "error");
        rows = [];
      }
    }
    if (seq !== r.seq || state.rootDir !== root) return false;
    r.rows = rows;
    return true;
  }

  function render() {
    const c = r.container;
    if (!c) return;
    const rows = r.rows;

    c.innerHTML = `
      <div class="page-toolbar ref-toolbar">
        <div class="page-head"><span class="page-label">References</span><span class="page-meta">${rows.length ? `${rows.length} external source${rows.length === 1 ? "" : "s"}` : "External sources"}</span></div>
        <div class="spacer"></div>
        <button class="btn ghost sm" id="ref-refresh">Refresh</button>
        <div class="split-btn" id="ref-export">
          <button class="btn ghost sm split-main" id="ref-export-main" title="Download all citations as plain text">⤓ Export</button>
          <button class="btn ghost sm split-caret" id="ref-export-toggle" title="Export options" aria-label="Export options">▾</button>
          <div class="split-menu" id="ref-export-menu" hidden>
            <div class="split-menu-item" data-export="txt"><span class="bm-label">Citations — plain text (.txt)</span></div>
            <div class="split-menu-item" data-export="ris"><span class="bm-label">Reference manager (.ris)</span></div>
            <div class="split-menu-item" data-export="csv"><span class="bm-label">Full table — all fields (.csv)</span></div>
          </div>
        </div>
      </div>
      <div class="page-body ref-body">
        ${!state.rootDir ? `
          <div class="page-empty">
            <div class="glyph">§</div>
            <h2>No output folder open</h2>
            <p>Set an <strong>Output Root Folder</strong> in Settings, then import specimens from the GBIF tab.</p>
          </div>`
        : rows.length === 0 ? `
          <div class="page-empty">
            <div class="glyph">§</div>
            <h2>No references yet</h2>
            <p>Open the <strong>GBIF</strong> tab, find a specimen, and click
              <em>Add to Library</em>. Each imported occurrence — image, id, URL and
              citation — is recorded here.</p>
          </div>` : `
          <div class="ref-list">
            ${rows.map(renderRow).join("")}
          </div>`}
      </div>`;

    const rf = c.querySelector("#ref-refresh");
    if (rf) rf.addEventListener("click", async () => { if (await load()) render(); });
    wire();
  }

  function renderRow(row) {
    const thumb = fileUri(row.file_path);
    // A row kept for a species project, whose library image is already gone,
    // has nothing left to remove.
    const noRemove = !thumb && (row.species || []).length
      ? ` disabled title="${esc(`The citation stays in References while ${speciesUse(row.species)} this image. Its library image was already removed.`)}"`
      : "";
    return `
      <div class="ref-row" data-id="${row.id}">
        <div class="ref-thumb">
          ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy"/>` : "<span>§</span>"}
        </div>
        <div class="ref-main">
          <div class="ref-line1">
            <span class="ref-badge">GBIF</span>
            <span class="ref-id mono">GBIF ID ${esc(row.gbif_id)}</span>
            ${row.scientific_name ? `<span class="ref-sci">${esc(row.scientific_name)}</span>` : ""}
            ${row.country ? `<span class="ref-meta">· ${esc(row.country)}</span>` : ""}
            ${(row.species || []).map(n => `<span class="ref-species" title="Its image was copied into this species project">In: ${esc(speciesLabel(n))}</span>`).join("")}
          </div>
          ${row.occurrence_url ? `<div class="ref-url">
            <a href="${esc(row.occurrence_url)}" target="_blank" rel="noopener noreferrer" class="ref-link">${esc(row.occurrence_url)}</a>
          </div>` : ""}
          <div class="ref-citation">${esc(row.citation || "—")}</div>
          <div class="ref-sub mono small">
            imported ${esc(fmtDate(row.created_at))}
            ${row.dataset_doi ? ` · dataset ${esc(row.dataset_doi)}` : ""}
            ${row.image_url ? ` · <a href="${esc(row.image_url)}" target="_blank" rel="noopener noreferrer" class="ref-link">image source</a>` : ""}
            ${row.file_path ? "" : " · library image removed"}
          </div>
        </div>
        <div class="ref-actions">
          <button class="btn ghost sm" data-copy="${row.id}">Copy citation</button>
          ${thumb ? `<button class="btn ghost sm" data-view="${row.id}">View image</button>` : ""}
          ${thumb && row.hidden && row.usable && !(row.species || []).length ? `<button class="btn ghost sm" data-unhide="${row.id}" title="Put this image back in the GBIF selection, from which you can create a species project">Add to selection</button>` : ""}
          <button class="btn danger sm" data-del="${row.id}"${noRemove}>Remove</button>
        </div>
      </div>`;
  }

  // --- export -------------------------------------------------------------
  function slug() {
    const base = state.rootDir ? state.rootDir.split(/[\\/]/).filter(Boolean).pop() : "references";
    return (base || "references").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "references";
  }

  function downloadFile(filename, text, mime) {
    const blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
  }

  function exportTxt() {
    if (!r.rows.length) return toast("No references to export.", "error");
    const txt = r.rows.map(row => (row.citation || row.occurrence_url || `GBIF ${row.gbif_id}`).replace(/\s*\n\s*/g, " ")).join("\n");
    downloadFile(`${slug()}-citations.txt`, txt);
    toast(`Exported ${r.rows.length} citation(s).`);
  }

  function risRecord(row) {
    const clean = (v) => String(v == null ? "" : v).replace(/[\r\n]+/g, " ").trim();
    const year = (String(row.citation || "").match(/\((\d{4})\)/) || [])[1] || String(row.created_at || "").slice(0, 4);
    const L = ["TY  - DATA"];
    if (row.scientific_name) L.push(`TI  - ${clean(row.scientific_name)}`);
    if (row.dataset_title) L.push(`T2  - ${clean(row.dataset_title)}`);
    if (year) L.push(`PY  - ${year}`);
    if (row.dataset_doi) L.push(`DO  - ${clean(row.dataset_doi)}`);
    if (row.occurrence_url) L.push(`UR  - ${clean(row.occurrence_url)}`);
    if (row.country) L.push(`AD  - ${clean(row.country)}`);
    L.push("DP  - GBIF.org");
    L.push(`AN  - ${clean(row.gbif_id)}`);
    if (row.citation) L.push(`N1  - ${clean(row.citation)}`);
    L.push("ER  - ");
    return L.join("\r\n");
  }
  function exportRis() {
    if (!r.rows.length) return toast("No references to export.", "error");
    const ris = r.rows.map(risRecord).join("\r\n\r\n") + "\r\n";
    downloadFile(`${slug()}-references.ris`, ris, "application/x-research-info-systems");
    toast(`Exported ${r.rows.length} reference(s) as RIS.`);
  }

  function csvCell(v) {
    if (v == null) return "";
    let s = typeof v === "object" ? JSON.stringify(v) : String(v);
    if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  function exportCsv() {
    if (!r.rows.length) return toast("No references to export.", "error");
    const header = ["source", "gbif_id", "citation", "scientific_name", "occurrence_url", "image_url",
      "dataset_title", "dataset_doi", "catalog_number", "country", "latitude", "longitude", "imported_at", "file_path"];
    const lines = [header.map(csvCell).join(",")];
    for (const row of r.rows) {
      lines.push([
        "GBIF", row.gbif_id, row.citation, row.scientific_name, row.occurrence_url, row.image_url,
        row.dataset_title, row.dataset_doi, row.catalog_number, row.country, row.latitude, row.longitude,
        row.created_at, row.file_path,
      ].map(csvCell).join(","));
    }
    // BOM so Excel reads UTF-8 correctly.
    downloadFile(`${slug()}-references.csv`, "﻿" + lines.join("\r\n"), "text/csv;charset=utf-8");
    toast(`Exported ${r.rows.length} reference(s) as CSV.`);
  }

  function toggleExportMenu(open) {
    const menu = r.container && r.container.querySelector("#ref-export-menu");
    if (!menu) return;
    const next = open == null ? menu.hidden : open;
    menu.hidden = !next;
    if (next) document.addEventListener("mousedown", onExportDocClick);
    else document.removeEventListener("mousedown", onExportDocClick);
  }
  function onExportDocClick(e) {
    const split = r.container && r.container.querySelector("#ref-export");
    if (split && split.contains(e.target)) return;
    toggleExportMenu(false);
  }

  function wire() {
    const c = r.container;

    // A thumbnail whose file is gone shows the placeholder. Inline onerror
    // handlers are blocked by the page CSP, and error events do not bubble.
    const list = c.querySelector(".ref-list");
    if (list) list.addEventListener("error", (e) => {
      if (e.target.tagName === "IMG") e.target.parentElement.classList.add("img-error");
    }, true);

    const exportMain = c.querySelector("#ref-export-main");
    if (exportMain) exportMain.addEventListener("click", exportTxt);
    const exportToggle = c.querySelector("#ref-export-toggle");
    if (exportToggle) exportToggle.addEventListener("click", () => toggleExportMenu());
    c.querySelectorAll("#ref-export-menu [data-export]").forEach(el => el.addEventListener("click", () => {
      toggleExportMenu(false);
      const kind = el.dataset.export;
      if (kind === "txt") exportTxt();
      else if (kind === "ris") exportRis();
      else if (kind === "csv") exportCsv();
    }));

    c.querySelectorAll("[data-copy]").forEach(b => b.addEventListener("click", async () => {
      const row = r.rows.find(x => x.id === Number(b.dataset.copy));
      if (!row) return;
      try { await navigator.clipboard.writeText(row.citation || ""); toast("Citation copied."); }
      catch (_) { toast("Could not copy.", "error"); }
    }));
    c.querySelectorAll("[data-view]").forEach(b => b.addEventListener("click", () => {
      const row = r.rows.find(x => x.id === Number(b.dataset.view));
      if (!row || !row.file_path) return;
      openLightbox(fileUri(row.file_path), `GBIF ${row.gbif_id}${row.scientific_name ? " — " + row.scientific_name : ""}`);
    }));
    c.querySelectorAll("[data-unhide]").forEach(b => b.addEventListener("click", async () => {
      const root = state.rootDir;
      if (!root) return;
      b.disabled = true;
      try {
        await window.api.gbif.setHidden(root, [Number(b.dataset.unhide)], false);
        if (state.rootDir === root) toast("Added to the GBIF selection.");
      } catch (err) {
        if (state.rootDir === root) toast(`Could not change the selection: ${err.message}`, "error");
      }
      if (state.rootDir !== root) return;
      if (await load()) render();
      if (GbifPage.isMounted()) GbifPage.refresh();
    }));
    c.querySelectorAll("[data-del]").forEach(b => b.addEventListener("click", async () => {
      const row = r.rows.find(x => x.id === Number(b.dataset.del));
      if (!row) return;
      if (!confirm(removeQuestion(row))) return;
      const root = state.rootDir;
      b.disabled = true;
      try {
        const res = await window.api.gbif.remove(row.id);
        if (state.rootDir !== root) return;
        if (await load()) render();
        if (GbifPage.isMounted()) GbifPage.refresh();
        const why = res && (res.species || []).length ? `, because ${speciesUse(res.species)} this image` : "";
        if (res && res.fileKept === "in-use") {
          // An alert, as for the files a species delete leaves behind, so the
          // path stays on screen. Only EBUSY means another program holds the
          // file; EACCES, EPERM and EROFS also come from permissions, a locked
          // file or a read-only drive.
          const advice = res.code === "EBUSY"
            ? "Close any program that uses it, then delete it yourself"
            : "It may be open in another program, locked, or in a folder or drive that cannot be changed. Once that is fixed, you can delete it yourself";
          alert(`${res.kept ? "Removed from your library" : "Reference removed"}, but the image file could not be deleted (${res.code}). ${advice}:\n${res.file}`
            + (res.kept ? `\n\nThe citation stays in References${why}.` : ""));
          return;
        }
        toast(res && res.kept
          ? (res.fileKept === "shared"
            ? `Removed from your library. The image file stays in the library folder because another library entry uses it, and the citation stays in References${why}.`
            : res.fileKept
            ? `Removed from your library. The image file was not deleted because it is not in the library folder, and the citation stays in References${why}.`
            : `Library image deleted. The citation stays in References${why}.`)
          : "Reference removed.");
      } catch (err) {
        b.disabled = false;
        if (state.rootDir === root) toast(err.message, "error");
      }
    }));
  }

  async function mount() {
    r.container = document.getElementById("references-panel");
    r.container.innerHTML = '<div class="page-body"><div class="ref-loading">Loading…</div></div>';
    if (await load()) render();
  }

  // Reloads the page while it is on screen (a hidden page reloads in mount()).
  async function refresh() {
    if (!r.container || r.container.classList.contains("hidden")) return;
    if (await load()) render();
  }

  // Sign-out: drop the previous account's rows; mount() reloads them.
  function reset() {
    r.seq++; // a load still in flight is ignored
    r.rows = [];
    if (r.container) r.container.innerHTML = "";
  }

  return { mount, refresh, reset };
})();


