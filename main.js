const { app, BrowserWindow, ipcMain, dialog, shell } = require("electron");
const path = require("path");
const fs   = require("fs");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });
const auth = require("./auth-service");
const db   = require("./database");
const gbifService  = require("./gbif-service");
const gbifCapture  = require("./gbif-capture");
const vvClient     = require("./vouchervision-client");
const vvEmulator   = require("./vouchervision-emulator");
const imageNormalize = require("./image-normalize");
const geminiClient = require("./gemini-client");
const ocrTesseract = require("./ocr-tesseract");

let mainWindow;
let activeRun   = null; // { type, cancel, controller } while a native pipeline runs
let currentUser = null; // { id, uid, email, username, emailVerified } while signed in

// ── VoucherVisionGO settings ──────────────────────────────────────────────────
// Prefilled with the experimental IRIS_Electron settings (see its .env.example).
// `backend` picks how specimens are processed:
//   "emulator" — vouchervision-emulator/ runs the OCR + parsing Gemini calls
//                locally with the existing `geminiApiKey` setting (default).
//   "remote"   — vouchervision-client.js posts to the VoucherVisionGO server,
//                authenticating with the `authToken` setting.
// Keys are NOT stored here. These are seeded into the user-managed
// settings.json and are editable there.
const VV_DEFAULTS = {
  backend:          "emulator",
  ocrThinkingLevel: "low",      // emulator: Gemini 3 thinking level for the OCR call
  llmThinkingLevel: "low",      // emulator: Gemini 3 thinking level for the parsing call
  geminiApiBase:    "https://generativelanguage.googleapis.com",
  geminiApiVersion: "v1beta",
  prepConcurrency:  4,          // emulator: images resized at once (CPU-bound)
  geminiConcurrency: 4,         // emulator: Gemini calls in flight at once (capped at image count)
  apiBaseUrl:       "https://vouchervision-go-738307415303.us-central1.run.app",
  endpoint:         "/process",
  prompt:           "SLTPvM_full.yaml",
  engines:          "gemini-3.1-pro-preview",
  llmModel:         "gemini-3.1-pro-preview",
  ocrOnly:          false,
  notebookMode:     false,
  skipLabelCollage: false,
  includeWfo:       true,
  includeCop90:     true,
  vertexProject:    "",
  vertexRegion:     "global",
  concurrency:      4,          // remote: how many images submit to the server at once
  submitTimeoutMs:  300000,     // 5-minute per-image timeout
  maxRetries:       2,          // retries on network / 5xx errors
};

// ── Red List summary (native Gemini) settings ─────────────────────────────────
// Seeded into settings.json; the API key reuses the existing `geminiApiKey`.
const REDLIST_DEFAULTS = {
  model:     "gemini-3.1-pro-preview",
  apiBase:   "https://generativelanguage.googleapis.com",
  timeoutMs: 300000,
  inferHabitat: true, // ask Gemini to propose IUCN habitat categories, each marked "Inferred:"
};

// ── Settings (shared API key) ─────────────────────────────────────────────────
const settingsPath = path.join(app.getPath("userData"), "settings.json");
function loadSettings() {
  try { if (fs.existsSync(settingsPath)) return JSON.parse(fs.readFileSync(settingsPath, "utf-8")); } catch (_) {}
  return {};
}
function saveSettings(data) {
  try { fs.writeFileSync(settingsPath, JSON.stringify(data, null, 2)); } catch (_) {}
}

// Seed the VoucherVisionGO + Red List constants into settings.json (merging over
// anything the user has already edited) so they live in the user-managed file.
function ensureSettingsDefaults() {
  const s = loadSettings();
  s.vouchervision = { ...VV_DEFAULTS,      ...(s.vouchervision || {}) };
  s.redlist       = { ...REDLIST_DEFAULTS, ...(s.redlist || {}) };
  saveSettings(s);
}

// Build the config the native VV client expects: seeded/edited VV settings plus
// the API key from the existing `authToken` setting.
function buildVvConfig(settings) {
  const vv = { ...VV_DEFAULTS, ...(settings.vouchervision || {}) };
  vv.apiKey       = settings.authToken || "";
  vv.geminiApiKey = settings.geminiApiKey || "";
  return vv;
}

// Map the VV settings block onto the emulator's processImage() config.
function buildEmulatorConfig(vv) {
  return {
    apiKey:           vv.geminiApiKey,
    apiBase:          vv.geminiApiBase,
    apiVersion:       vv.geminiApiVersion,
    engines:          vv.engines,
    llmModel:         vv.llmModel,
    prompt:           vv.prompt,
    ocrThinkingLevel: vv.ocrThinkingLevel,
    llmThinkingLevel: vv.llmThinkingLevel,
    ocrOnly:          vv.ocrOnly,
    notebookMode:     vv.notebookMode,
    timeoutMs:        vv.submitTimeoutMs,
    maxRetries:       vv.maxRetries,
  };
}

// Build the Red List config: seeded/edited settings plus the existing gemini key.
function buildRedlistConfig(settings) {
  const rl = { ...REDLIST_DEFAULTS, ...(settings.redlist || {}) };
  rl.apiKey = settings.geminiApiKey || "";
  return rl;
}

// ── Native Red List summary generation (ports pipeline.py) ────────────────────
const REDLIST_SECTION_KEYS = ["taxonomy", "geographic_range", "habitat", "ecology", "use_and_trade", "threats"];

// Red List prompt; buildRedlistPrompt fills {language}, {records}, the two
// habitat inference slots and {documentText}.
const REDLIST_PROMPT_TEMPLATE = `
You are extracting Red List assessment information from herbarium specimen OCR records.{documentText}

LANGUAGE REQUIREMENT — CRITICAL:
Write the entire output in {language}. All section text, narratives, labels, and any stated
unavailability must be in {language}. Do not mix languages.

Use only information present in the records. Do not invent information.{habitatException}

CRITICAL CITATION RULE:
Every specimen filename must be cited individually, each preceded by its own "source_image:" prefix.
This prefix MUST always be written as exactly "source_image:" regardless of the output language.
The filename cited must be the exact value of the "source_image" field from the record — do NOT add any file extension such as .json, .jpg, .png etc.
NEVER translate, abbreviate, or change this prefix. It must appear in English in ALL outputs.
CORRECT:  source_image: abc123, source_image: def456
WRONG:    source_image: abc123, def456
WRONG:    source: abc123
WRONG:    fuente: abc123
WRONG:    fonte: abc123
WRONG:    quelle: abc123
Only "source_image:" is acceptable — never anything else.

FORMATTING RULES (applied within each section value):
1. Sub-criteria use a bullet line with a bold label, formatted exactly as:
*   **Label**
Narrative text follows on the next line(s) as plain text.
2. Bold (**text**) ONLY for sub-criterion labels.
3. Italic (*text*) ONLY for scientific names.
4. No markdown headers (##), horizontal rules (---), or extra symbols.

CORRECT example for one section value:
"*   **Accepted scientific name**\\nThe accepted name is *Carissa spinarum* L. (source_image: abc123, source_image: def456).\\n\\n*   **Taxonomic notes**\\nNo information available from specimen records."

OUTPUT FORMAT — CRITICAL:
You MUST respond with ONLY a valid JSON object. No prose before or after. No markdown fences.
The JSON must have exactly these six keys:
  "taxonomy", "geographic_range", "habitat", "ecology", "use_and_trade", "threats"

Each value is a plain string containing the formatted assessment text for that section.

If information is not available for a section, use:
"No information available from specimen records."

SECTION REQUIREMENTS:

taxonomy:
* Accepted scientific name
* Identification history and taxonomic notes
* Any uncertainty in identification

geographic_range:
* Countries, states, provinces, localities
* Distribution patterns, elevation range, geographic concentrations
* GPS coordinates: for each specimen with decimalLatitude/decimalLongitude, report coordinates
  and note whether inferredGPSConfidence is "verbatim" or inferred

habitat:
* Habitat descriptions, substrate, vegetation, moisture conditions
* Habitat patterns and unusual habitats
* IUCN Habitat Classification Scheme categories
{habitatInference}
ecology:
* Growth form, life history, phenology (flowering/fruiting/sterile)
* Associated vegetation, ecological observations
* Elevational and substrate preferences

use_and_trade:
* Medicinal, food, ornamental, timber, fiber, cultural use
* Cultivation, harvesting, trade
* Only report uses explicitly mentioned

threats:
* Habitat destruction, agriculture, grazing, logging, urbanization, fire, invasive species
* Protected areas, reserves, ex situ collections
* IUCN Threat scheme classification

Records:
{records}
`;

// Habitat inference, in Mehreen's wording plus one line that keeps "Inferred:"
// in English. With redlist.inferHabitat off both slots are empty and the
// prompt is the one used before.
const REDLIST_HABITAT_EXCEPTION = `
The ONE exception is the habitat section, where inference is required (see HABITAT INFERENCE below).`;
const REDLIST_HABITAT_INFERENCE = `
HABITAT INFERENCE (habitat section only):
For the sub-criterion "IUCN Habitat Classification Scheme categories" you MUST propose the most likely
IUCN Habitat Classification Scheme categories (e.g. "1.6 Forest - Subtropical/Tropical Moist Lowland"),
even when no habitat is stated on any label. Base the prediction on the evidence in the records:
locality, country, coordinates, elevation, growth form, associated vegetation and any habitat notes.
Rules for this inference:
1. Begin each predicted category with the word "Inferred:" so it is clearly separate from facts stated on labels.
   Like "source_image:", the word "Inferred:" must always be written exactly as "Inferred:" in English, regardless of the output language.
2. After each prediction give the evidence it rests on, with source_image citations where the evidence comes from specific records.
3. State your confidence (high, medium or low) for each predicted category.
4. Never present an inferred category as if it were written on a label. Facts stated on labels go in the other
   habitat sub-criteria, without the "Inferred:" prefix.
5. Only if the records contain nothing at all that could indicate habitat (no locality, coordinates or elevation),
   write "No information available from specimen records." for this sub-criterion.
This inference applies ONLY to the IUCN habitat categories. All other sections must still contain only information present in the records.
`;

// Only when the records include text read by OCR (see buildRedlistRecords);
// otherwise the slot is empty and the prompt is the one used before.
const REDLIST_DOCUMENT_TEXT = `
Records with "record_type": "document_text" are text read from printed literature such as textbook pages, not specimen labels.`;

// One pass with a function replacer: "$&", "$'" and the like in the records or
// the language stay literal, and inserted text is never searched for slots.
function buildRedlistPrompt(language, records, rl) {
  const slots = {
    language,
    records: JSON.stringify(records, null, 2),
    habitatException: rl.inferHabitat ? REDLIST_HABITAT_EXCEPTION : "",
    habitatInference: rl.inferHabitat ? REDLIST_HABITAT_INFERENCE : "",
    documentText: records.some(r => r && r.record_type === "document_text") ? REDLIST_DOCUMENT_TEXT : "",
  };
  return REDLIST_PROMPT_TEMPLATE.replace(/\{(language|records|habitatException|habitatInference|documentText)\}/g, (_, key) => slots[key]);
}

// onUnreadable(file, reason) is called for each JSON file that cannot be read
// or parsed; that file is left out of the records. Records of text read by OCR
// (transcription_engine "tesseract…") start with record_type "document_text";
// all other records keep their shape.
function buildRedlistRecords(speciesDir, onUnreadable) {
  const files = fs.readdirSync(speciesDir)
    .filter(f => f.endsWith(".json") && f !== "red_list_summary_rd.json" && !f.startsWith("_"));
  const records = [];
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(speciesDir, f), "utf-8"));
      const fmt = data.formatted_json || data;  // wrapped (VVGO/emulator) or flat VoucherVision JSON
      const documentText = /^tesseract/i.test(String(data.transcription_engine || ""));
      records.push({
        ...(documentText ? { record_type: "document_text" } : {}),
        filename: f,
        source_image: path.basename(f, ".json"),
        scientificName:           fmt.scientificName ?? null,
        country:                  fmt.country ?? null,
        stateProvince:            fmt.stateProvince ?? null,
        locality:                 fmt.locality ?? null,
        decimalLatitude:          fmt.decimalLatitude ?? null,
        decimalLongitude:         fmt.decimalLongitude ?? null,
        inferredGPSConfidence:    fmt.inferredGPSConfidence ?? null,
        habitat:                  fmt.habitat ?? null,
        specimenDescription:      fmt.specimenDescription ?? fmt.specimenNotes ?? null,
        minimumElevationInMeters: fmt.minimumElevationInMeters ?? null,
        maximumElevationInMeters: fmt.maximumElevationInMeters ?? null,
        collectionDate:           fmt.collectionDate ?? null,
        additionalText:           fmt.additionalText ?? null,
        ocr_text:                 data.ocr ?? null,
      });
    } catch (err) {
      if (onUnreadable) onUnreadable(f, err.message);
    }
  }
  return records;
}

// Plain-text copy of a summary for reading outside the app (same layout as the
// former pipeline.py output). Non-fatal: the JSON file is the primary output.
const REDLIST_SECTION_TITLES = {
  taxonomy:         "1. Taxonomy",
  geographic_range: "2. Geographic Range",
  habitat:          "3. Habitat",
  ecology:          "4. Ecology",
  use_and_trade:    "5. Use and Trade",
  threats:          "6. Threats and Conservation Actions",
};

function writeRedlistText(speciesDir, output) {
  const rule = "=".repeat(60);
  const lines = [
    "IRIS — Integrated Red List Inference from Specimens",
    rule,
    `Species:   ${String(output.species || "").replace(/_/g, " ")}`,
    `Language:  ${output.language || "English"}`,
    `Model:     ${output.model || ""}`,
    `Generated: ${output.generated_at || ""}`,
    rule,
    "",
  ];
  for (const [key, title] of Object.entries(REDLIST_SECTION_TITLES)) {
    const text = String((output.sections || {})[key] || "No information available from specimen records.")
      .replace(/^\*\s+/gm, "  • ")            // bullets first, so "*   **Label**" isn't read as italics
      .replace(/\*\*(.+?)\*\*/g, "$1")      // bold
      .replace(/\*([^*\n]+?)\*/g, "$1");     // italic (single line)
    lines.push(title, "-".repeat(title.length), text, "");
  }
  try { fs.writeFileSync(path.join(speciesDir, "red_list_summary_rd.txt"), lines.join("\n") + "\n", "utf-8"); } catch (_) {}
}

function parseRedlistResponse(text) {
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
  const s = t.indexOf("{"), e = t.lastIndexOf("}");
  if (s !== -1 && e !== -1) t = t.slice(s, e + 1);
  const parsed = JSON.parse(t);
  for (const k of REDLIST_SECTION_KEYS) {
    if (!(k in parsed)) parsed[k] = "No information available from specimen records.";
  }
  return parsed;
}

async function runRedlistNative(rootDir, speciesName, language) {
  const send = (msg) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("pipeline-event", msg); };
  const settings = loadSettings();
  const rl = buildRedlistConfig(settings);
  const user = currentUser;
  const lang = language || "English";

  if (!rl.apiKey)              { send({ event: "fatal", message: "No Gemini API key set. Add it in Settings." }); send({ event: "closed", code: 1 }); return; }
  if (!fs.existsSync(rootDir)) { send({ event: "fatal", message: `Output root not found: ${rootDir}` }); send({ event: "closed", code: 1 }); return; }

  let names;
  if (speciesName) {
    if (!fs.existsSync(path.join(rootDir, speciesName))) { send({ event: "fatal", message: `Species folder not found: ${speciesName}` }); send({ event: "closed", code: 1 }); return; }
    names = [speciesName];
  } else {
    // Hidden folders (names starting with ".") are not species.
    names = fs.readdirSync(rootDir, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith(".")).map(d => d.name).sort();
  }

  const run = { type: "redlist", cancel: false, controller: new AbortController() };
  activeRun = run;
  send({ event: "start", total: names.length });

  let succeeded = 0, failed = 0;
  for (const sp of names) {
    if (run.cancel) break;
    const speciesDir = path.join(rootDir, sp);
    try {
      const records = buildRedlistRecords(speciesDir, (f, reason) =>
        send({ event: "progress", species: sp, status: "warn", message: `Could not read ${f}: ${reason}` }));
      if (!records.length) { send({ event: "progress", species: sp, status: "skip", message: "No JSON specimen files found" }); failed++; continue; }

      send({ event: "progress", species: sp, status: "start", message: `Reading ${records.length} specimen records…` });
      send({ event: "progress", species: sp, status: "generating", message: `Sending ${records.length} records to Gemini — this may take a few minutes…` });
      const prompt = buildRedlistPrompt(lang, records, rl);

      const text = await geminiClient.generateJson({
        apiKey: rl.apiKey, model: rl.model, apiBase: rl.apiBase,
        prompt, timeoutMs: rl.timeoutMs, signal: run.controller.signal,
      });

      let sections;
      try {
        sections = parseRedlistResponse(text);
      } catch (e) {
        try { fs.writeFileSync(path.join(speciesDir, "_debug_response.txt"), text); } catch (_) {}
        send({ event: "error", species: sp, message: `JSON parse failed: ${e.message}. Check _debug_response.txt in species folder.` });
        failed++; continue;
      }

      const output = {
        generated_at: new Date().toISOString(),
        model: rl.model, language: lang, species: sp, sections,
      };
      fs.writeFileSync(path.join(speciesDir, "red_list_summary_rd.json"), JSON.stringify(output, null, 2));
      writeRedlistText(speciesDir, output);
      if (user) { try { db.updateSummary(user.id, sp, rootDir, output); } catch (_) {} }

      send({ event: "done", species: sp });
      succeeded++;
    } catch (err) {
      if (run.cancel) break;
      const message = geminiClient.friendlyGeminiError(err, { model: rl.model });
      send({ event: "error", species: sp, message });
      // The service's own words, muted under the friendly line (key removed).
      const detail = geminiClient.errorDetail(err, [rl.apiKey]);
      if (detail && !message.includes(detail)) send({ event: "progress", species: sp, status: "log", message: detail });
      failed++;
    }
  }

  activeRun = null;
  // On cancel the renderer has already logged "cancelled"; a "finish" event
  // would flip the panel to "Pipeline complete".
  if (!run.cancel) send({ event: "finish", total: names.length, succeeded, failed });
  send({ event: "closed", code: run.cancel ? 1 : 0 });
}

// ── Window ────────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280, height: 820, minWidth: 900, minHeight: 600,
    backgroundColor: "#0f1a0f",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: process.platform === "darwin" ? { x: 14, y: 13 } : undefined, // centered in the 38px tab bar
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true, // GBIF tab embeds gbif.org in a <webview>
    },
  });
  mainWindow.loadFile("index.html");
  if (process.platform === "darwin") {
    mainWindow.webContents.on("did-finish-load", () => {
      mainWindow.webContents.executeJavaScript(
        'document.body.classList.add("platform-mac")'
      );
    });
  }
  gbifCapture.setup(mainWindow); // silent capture of attachment-style GBIF images
}

app.whenReady().then(async () => {
  await db.init(app.getPath("userData"));
  ensureSettingsDefaults();
  createWindow();
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// ── Auth IPC ──────────────────────────────────────────────────────────────────
function isAppSender(event) {
  return mainWindow && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame;
}

function handleApp(channel, action) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isAppSender(event)) return { error: "Application request denied." };
    try {
      requireUser();
      return await action(event, ...args);
    } catch (err) { return { error: err.message }; }
  });
}

let authBusy = false;
function authHandler(action) {
  return async (event, ...args) => {
    // Reject requests from embedded pages and child frames.
    if (!isAppSender(event)) {
      return { error: "Authentication request denied." };
    }
    if (authBusy) return { error: "Please wait for the current request." };
    authBusy = true;
    try { return await action(...args); }
    catch (err) { return { error: auth.errorMessage(err) }; }
    finally { authBusy = false; }
  };
}

function verificationRequired(user, message) {
  return { ok: true, verificationRequired: true, email: user.email, message };
}

async function completeSignIn(user) {
  // Firebase authentication alone does not grant access to IRIS.
  if (!user.emailVerified) return verificationRequired(user, "Verify your email before continuing.");
  try {
    const profile = db.getFirebaseProfile(auth.projectId(), user);
    currentUser = { id: profile.id, uid: user.uid, email: user.email, username: user.email, emailVerified: true };
    return { ok: true, user: currentUser };
  } catch (err) {
    await auth.logout();
    throw err;
  }
}

async function authenticate(method, email, password) {
  if (currentUser) return { error: "Sign out before switching accounts." };
  const user = await auth[method](email, password);
  if (user.emailVerified) return completeSignIn(user);
  const prefix = method === "register" ? "Account created. " : "";
  try {
    await auth.sendVerification();
    return verificationRequired(user, prefix + "Verification email requested. Check your inbox and spam folder, then verify below.");
  } catch (err) {
    return verificationRequired(user, prefix + "Your email is not verified. " + auth.errorMessage(err));
  }
}

ipcMain.handle("auth-register", authHandler((email, password) => authenticate("register", email, password)));
ipcMain.handle("auth-login", authHandler((email, password) => authenticate("login", email, password)));
ipcMain.handle("auth-check-verification", authHandler(async () => {
  if (currentUser) return { ok: true, user: currentUser };
  return completeSignIn(await auth.checkVerification());
}));
ipcMain.handle("auth-resend-verification", authHandler(async () => {
  if (currentUser) return { error: "Your email is already verified." };
  await auth.sendVerification();
  return verificationRequired(auth.pendingUser(), "Verification email requested. Check your inbox and spam folder.");
}));
ipcMain.handle("auth-reset-password", authHandler(async email => {
  await auth.resetPassword(email);
  return { ok: true };
}));
ipcMain.handle("auth-logout", authHandler(async () => {
  if (activeRun) return { error: "Stop the running pipeline before signing out." };
  await auth.logout();
  currentUser = null;
  return { ok: true };
}));
ipcMain.handle("auth-current", authHandler(() => currentUser));

// ── Helpers ───────────────────────────────────────────────────────────────────
const IMG_EXTS = [".jpg", ".jpeg", ".png", ".webp", ".tif", ".tiff", ".jfif", ".bmp", ".heic", ".heif", ".jp2"];

function scanPics(rootDir, speciesName) {
  const picsDir = path.join(rootDir, speciesName, "pics");
  const map = {};
  if (!fs.existsSync(picsDir)) return map;
  for (const f of fs.readdirSync(picsDir)) {
    const ext = path.extname(f).toLowerCase();
    if (!IMG_EXTS.includes(ext)) continue;
    // One entry per stem; prefer a copy Chromium can display (foo.jpg over foo.tif).
    const stem = path.basename(f, ext), p = path.join(picsDir, f);
    if (imageNormalize.preferForDisplay(map[stem], p)) map[stem] = p;
  }
  return map;
}

// How many images in pics/ have no transcription result (<stem>.json) yet, i.e.
// what the next transcription run in `mode` would process. Only reads the folder.
function countPendingImages(rootDir, speciesName, mode = "gemini") {
  const speciesDir = path.join(rootDir, speciesName);
  const noText = mode === "ocr" ? noTextStems(speciesDir) : new Set();
  return Object.keys(scanPics(rootDir, speciesName))
    .filter(stem => !noText.has(stem) && !fs.existsSync(path.join(speciesDir, `${stem}.json`))).length;
}

// ── Transcription modes ───────────────────────────────────────────────────────
// "gemini": herbarium labels read into fields by Gemini (the VoucherVision
// emulator or server, as configured). "ocr": printed text such as textbook
// pages, read by Tesseract on this computer without any network access.
const TRANSCRIBE_MODES = ["gemini", "ocr"];

// The mode a renderer asked for in `opts` ({ mode }): undefined when it named
// none, null when it is not a known mode.
function requestedMode(opts) {
  if (opts == null) return undefined;
  if (typeof opts !== "object") return null;
  if (opts.mode == null) return undefined;
  return TRANSCRIBE_MODES.includes(opts.mode) ? opts.mode : null;
}

// The mode a renderer asked for in `opts` ({ mode }): "gemini" when it is
// missing, null when it is not a known mode.
function transcribeMode(opts) {
  const mode = requestedMode(opts);
  return mode === undefined ? "gemini" : mode;
}

// The mode a species' run uses, the first rule that applies: the mode asked
// for; the mode stored for the species; "ocr" when its newest result was read
// by Tesseract (a species with no stored mode, for example one made before
// modes were stored, or added to this account with "Import existing species
// folders"); else "gemini". recordedEngine() gives that newest result's
// transcription_engine and is called only when nothing is stored.
function resolveTranscribeMode(asked, stored, recordedEngine) {
  if (TRANSCRIBE_MODES.includes(asked))  return asked;
  if (TRANSCRIBE_MODES.includes(stored)) return stored;
  return /^tesseract/i.test(String(recordedEngine() || "")) ? "ocr" : "gemini";
}

// The transcription_engine of the newest result (<stem>.json) in speciesDir,
// or null when there is none or it names no engine. Only reads the folder.
function newestResultEngine(speciesDir) {
  try {
    let newest = null;
    for (const f of fs.readdirSync(speciesDir)) {
      if (!f.endsWith(".json") || f.startsWith("red_list_summary")) continue;
      try {
        const time = fs.statSync(path.join(speciesDir, f)).mtimeMs;
        if (!newest || time > newest.time) newest = { f, time };
      } catch (_) {}
    }
    if (!newest) return null;
    const data = JSON.parse(fs.readFileSync(path.join(speciesDir, newest.f), "utf-8"));
    return data && typeof data.transcription_engine === "string" ? data.transcription_engine : null;
  } catch (_) { return null; }
}

// The mode of species speciesName of `user` in rootDir, or `asked` when it is
// a mode (see resolveTranscribeMode).
function speciesMode(user, rootDir, speciesName, asked) {
  return resolveTranscribeMode(asked, db.getSpeciesMode(user.id, rootDir, speciesName), () => {
    const dir = speciesDirIn(rootDir, speciesName);
    return dir ? newestResultEngine(dir) : null;
  });
}

// Stores the mode of a species for its later runs. Never throws: a mode that
// was not stored only means later runs fall back to the other rules. An
// unchanged mode is not written again (every write saves the whole database).
function storeSpeciesMode(user, rootDir, speciesName, mode) {
  try {
    if (db.getSpeciesMode(user.id, rootDir, speciesName) === mode) return;
    db.setSpeciesMode(user.id, rootDir, speciesName, mode);
  }
  catch (err) { console.warn(`[IRIS] Could not store the transcription mode of ${speciesName}: ${err.message}`); }
}

// ── Images OCR found no text in ───────────────────────────────────────────────
// An image in which OCR recognized no text (a blank page, the back of a sheet)
// gets no <stem>.json, so it would stay "not transcribed yet" for good and keep
// the species page's retry box on screen. OCR runs therefore list it in
// <species>/vv_run/ocr_no_text.json (in a subfolder, so it is never counted as
// a specimen), matched by stem like <stem>.json. For OCR it is then no longer
// pending: OCR runs skip it and the OCR-mode count leaves it out. A Gemini run
// still tries it, as Gemini may read what Tesseract cannot. Adding an image
// with the same name again takes it off the list, so it is read again. A
// TIFF, BMP, HEIC/HEIF or JPEG 2000 image is then read from the .jpg copy
// already in pics/, which normalizePics does not make again.
const NO_TEXT_LIST = path.join("vv_run", "ocr_no_text.json");
const stemOf = f => path.basename(f, path.extname(f));

// The listed file names; [] when there is no list or it cannot be read.
function readNoText(speciesDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(speciesDir, NO_TEXT_LIST), "utf-8"));
    return Array.isArray(data && data.files) ? data.files.filter(f => typeof f === "string") : [];
  } catch (_) { return []; }
}

function noTextStems(speciesDir) {
  return new Set(readNoText(speciesDir).map(stemOf));
}

// Throws if the list cannot be written.
function writeNoText(speciesDir, files) {
  fs.mkdirSync(path.join(speciesDir, "vv_run"), { recursive: true });
  fs.writeFileSync(path.join(speciesDir, NO_TEXT_LIST), JSON.stringify({ files: [...new Set(files)].sort() }, null, 2));
}

function markNoText(speciesDir, file) {
  const files = readNoText(speciesDir);
  if (!files.includes(file)) writeNoText(speciesDir, [...files, file]);
}

function unmarkNoText(speciesDir, stems) {
  const files = readNoText(speciesDir);
  const keep  = files.filter(f => !stems.includes(stemOf(f)));
  if (keep.length !== files.length) writeNoText(speciesDir, keep);
}

function scanSpecimens(rootDir, speciesName) {
  const dirPath = path.join(rootDir, speciesName);
  const specimens = [];
  for (const file of fs.readdirSync(dirPath).filter(f => f.endsWith(".json") && !f.startsWith("red_list_summary"))) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dirPath, file), "utf-8"));
      // VoucherVision's own per-image JSON is flat (fields at the top level, no
      // wrapper, no separate "ocr" key). Older files from the hosted API used a
      // {formatted_json: {...}, ocr: "..."} wrapper — support both shapes.
      const fmt = data.formatted_json || data;
      specimens.push({
        source_image:         path.basename(file, ".json"),
        filename:             file,
        scientific_name:      fmt.scientificName       || null,
        country:              fmt.country              || null,
        state_province:       fmt.stateProvince        || null,
        locality:             fmt.locality             || null,
        habitat:              fmt.habitat              || null,
        specimen_description: fmt.specimenDescription  || fmt.specimenNotes || null,
        min_elevation:        parseFloat(fmt.minimumElevationInMeters) || null,
        max_elevation:        parseFloat(fmt.maximumElevationInMeters) || null,
        collection_date:      fmt.collectionDate       || null,
        decimal_latitude:     parseFloat(fmt.decimalLatitude)  || null,
        decimal_longitude:    parseFloat(fmt.decimalLongitude) || null,
        gps_confidence:       fmt.inferredGPSConfidence || null,
        additional_text:      fmt.additionalText       || null,
        ocr_text:             data.ocr                 || null,
      });
    } catch (_) {}
  }
  return specimens;
}

function requireUser() {
  if (!currentUser || !currentUser.emailVerified) throw new Error("Sign in with a verified email to continue.");
  return currentUser;
}

function readSummaryFile(rootDir, speciesName) {
  const jsonPath = path.join(rootDir, speciesName, "red_list_summary_rd.json");
  const txtPath  = path.join(rootDir, speciesName, "red_list_summary_rd.txt");
  if (fs.existsSync(jsonPath)) {
    try { return JSON.parse(fs.readFileSync(jsonPath, "utf-8")); } catch (_) {}
  }
  if (fs.existsSync(txtPath)) {
    return { _legacy: true, raw: fs.readFileSync(txtPath, "utf-8") };
  }
  return null;
}

function summaryExists(rootDir, speciesName) {
  return fs.existsSync(path.join(rootDir, speciesName, "red_list_summary_rd.json"))
      || fs.existsSync(path.join(rootDir, speciesName, "red_list_summary_rd.txt"));
}

// ── IPC: get-last-folder ──────────────────────────────────────────────────────
handleApp("get-last-folder", () => {
  try {
    const user = requireUser();
    return {
      lastFolder:  db.getLastFolder(user.id),
      allFolders:  db.getUserFolders(user.id),
    };
  } catch (err) { return null; }
});

// ── IPC: load-folder-from-db ──────────────────────────────────────────────────
// Returns species list from DB without touching the filesystem
handleApp("load-folder-from-db", (_e, rootDir) => {
  try {
    const user    = requireUser();
    const rows    = db.getAllSpecies(user.id, rootDir);
    const species = rows.map(r => ({
      name:          r.name,
      displayName:   r.display_name,
      hasSummary:    r.has_summary === 1,
      specimenCount: r.specimen_count,
    }));
    return { rootDir, species };
  } catch (err) { return { error: err.message }; }
});

// ── IPC: pick-folder ──────────────────────────────────────────────────────────
handleApp("pick-folder", async () => {
  const user = requireUser();
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"], title: "Select IRIS Output Folder",
  });
  if (result.canceled || !result.filePaths.length) return null;

  const rootDir = result.filePaths[0];
  // Skip hidden folders and app folders such as the GBIF image folder ("_gbif").
  const entries = fs.readdirSync(rootDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("_"));

  const species = entries.map(e => {
    const name        = e.name;
    const dirPath     = path.join(rootDir, name);
    const summaryJsonPath = path.join(dirPath, "red_list_summary_rd.json");
    const summaryPath     = summaryJsonPath;
    const hasSummary      = fs.existsSync(summaryPath);
    const specimenCount = fs.readdirSync(dirPath).filter(f => f.endsWith(".json") && !f.startsWith("red_list_summary")).length;

    const row = db.upsertSpecies({ userId: user.id, name, displayName: name.replace(/_/g, " "), rootDir, specimenCount, hasSummary });

    if (hasSummary) {
      try {
        const raw = fs.readFileSync(summaryPath, "utf-8");
        const data = summaryPath.endsWith(".json") ? JSON.parse(raw) : raw;
        db.updateSummary(user.id, name, rootDir, data);
      } catch (_) {}
    }

    db.upsertSpecimens(row.id, scanSpecimens(rootDir, name));
    db.upsertPics(row.id, scanPics(rootDir, name));

    return { name, displayName: name.replace(/_/g, " "), hasSummary, specimenCount };
  }).sort((a, b) => a.name.localeCompare(b.name));

  return { rootDir, species };
});

// ── IPC: read-summary ─────────────────────────────────────────────────────────
handleApp("read-summary", async (_e, rootDir, speciesName) => {
  try {
    const user   = requireUser();
    const cached = db.getSummary(user.id, speciesName, rootDir);
    if (cached) return cached;

    // Try .json first, then .txt
    const jsonPath = path.join(rootDir, speciesName, "red_list_summary_rd.json");
    const txtPath  = path.join(rootDir, speciesName, "red_list_summary_rd.txt");

    if (fs.existsSync(jsonPath)) {
      const summaryJson = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
      db.updateSummary(user.id, speciesName, rootDir, summaryJson);
      return db.getSummary(user.id, speciesName, rootDir);
    }
    if (fs.existsSync(txtPath)) {
      const raw = fs.readFileSync(txtPath, "utf-8");
      db.updateSummary(user.id, speciesName, rootDir, raw);
      return { _legacy: true, raw };
    }
    return null;
  } catch (err) {
    return { error: err.message };
  }
});

// ── IPC: read-specimens ───────────────────────────────────────────────────────
handleApp("read-specimens", async (_e, rootDir, speciesName) => {
  try {
    const user = requireUser();
    const row  = db.getSpeciesByName(user.id, speciesName, rootDir);
    if (!row) return [];
    return db.getSpecimens(row.id).map(s => ({
      source_image:   s.source_image,
      lat:            s.decimal_latitude,
      lng:            s.decimal_longitude,
      confidence:     s.gps_confidence || "unknown",
      locality:       s.locality       || "",
      country:        s.country        || "",
      collectionDate: s.collection_date|| "",
    })).filter(s => s.lat != null && s.lng != null);
  } catch (err) { return []; }
});

// ── IPC: resolve-pics ─────────────────────────────────────────────────────────
handleApp("resolve-pics", async (_e, rootDir, speciesName) => {
  try {
    const user = requireUser();
    const row  = db.getSpeciesByName(user.id, speciesName, rootDir);
    if (!row) return {};
    return db.getPicsMap(row.id);
  } catch (err) { return {}; }
});

// ── IPC: pending-images ───────────────────────────────────────────────────────
// Number of the species' images not transcribed yet, for a run in opts.mode
// (default "gemini"). Read-only (refresh-species rewrites the species' rows), so
// it is cheap enough to call on every selection.
handleApp("pending-images", async (_e, rootDir, speciesName, opts) => {
  try {
    const user = requireUser();
    const mode = transcribeMode(opts);
    if (!mode) return 0;
    if (!speciesDirIn(rootDir, speciesName)) return 0;
    if (!db.getSpeciesByName(user.id, speciesName, rootDir)) return 0;
    return countPendingImages(rootDir, speciesName, mode);
  } catch (err) { return 0; }
});

// ── IPC: species-mode ─────────────────────────────────────────────────────────
// How the species' images are transcribed when a run names no mode: "gemini"
// or "ocr" (see speciesMode). Read-only.
handleApp("species-mode", async (_e, rootDir, speciesName) => {
  const user = requireUser();
  if (!db.getSpeciesByName(user.id, speciesName, rootDir)) return "gemini";
  return speciesMode(user, rootDir, speciesName);
});

// ── IPC: refresh-species ──────────────────────────────────────────────────────
handleApp("refresh-species", async (_e, rootDir, speciesName) => {
  try {
    const user        = requireUser();
    const dirPath     = path.join(rootDir, speciesName);
    const summaryJsonPath = path.join(dirPath, "red_list_summary_rd.json");
    const summaryPath     = summaryJsonPath;
    const hasSummary      = fs.existsSync(summaryPath);
    const specimenCount = fs.readdirSync(dirPath).filter(f => f.endsWith(".json") && !f.startsWith("red_list_summary")).length;

    const row = db.upsertSpecies({
      userId: user.id, name: speciesName,
      displayName: speciesName.replace(/_/g, " "),
      rootDir, specimenCount, hasSummary,
    });

    if (hasSummary) {
      try {
        const raw = fs.readFileSync(summaryPath, "utf-8");
        const data = summaryPath.endsWith(".json") ? JSON.parse(raw) : raw;
        db.updateSummary(user.id, speciesName, rootDir, data);
      } catch (_) {}
    }

    db.upsertSpecimens(row.id, scanSpecimens(rootDir, speciesName));
    db.upsertPics(row.id, scanPics(rootDir, speciesName));

    return { hasSummary, specimenCount };
  } catch (err) { return { error: err.message }; }
});

// ── IPC: api-key (shared) ─────────────────────────────────────────────────────
// ── IPC: delete-species ───────────────────────────────────────────────────────
// The folder of species `speciesName`, or null unless it is a direct child of
// rootDir, so a delete never reaches rootDir itself or anything outside it.
// `p` is the path module (tests pass path.win32).
function speciesDirIn(rootDir, speciesName, p = path) {
  if (typeof rootDir !== "string" || typeof speciesName !== "string" || !rootDir || !speciesName) return null;
  if (p.sep === "\\" && speciesName.includes(":")) return null; // drive or NTFS stream, not a folder name
  const root = p.resolve(rootDir);
  const dir  = p.resolve(root, speciesName);
  return p.dirname(dir) === root && p.basename(dir) === speciesName ? dir : null;
}

// Deletes a species folder without ever leaving it half deleted. It is first
// renamed to a dot-prefixed sibling, which the app's folder scans skip (Finder
// hides it; Windows Explorer does not). The rename is atomic, and Windows
// refuses it while a file inside is in use, so a locked folder is left exactly
// as it was. A refused rename is retried for about 6 s, as the recursive
// delete used to retry. Returns { ok } (also when the folder was already gone),
// { ok, leftover } when the renamed folder could not be removed (the caller
// reports its path), or { error } when nothing changed.
async function removeSpeciesFolder(speciesDir, { attempts = 7, delayMs = 300 } = {}) {
  // At most 50 code points of the name (200 UTF-8 bytes), so the trash name
  // fits every file system's 255-byte name limit however long the name is.
  const tag = Array.from(path.basename(speciesDir)).slice(0, 50).join("").replace(/[. ]+$/, "");
  const trashDir = path.join(path.dirname(speciesDir), `.deleting-${Date.now()}-${tag}`);
  for (let attempt = 1; ; attempt++) {
    try { fs.renameSync(speciesDir, trashDir); break; }
    catch (err) {
      if (err.code === "ENOENT") return { ok: true };
      const locked = /^(EPERM|EBUSY|EACCES|ENOTEMPTY)$/.test(err.code);
      // Antivirus, indexing or sync clients often hold a just-written file
      // briefly. A retried rename moves the whole folder or nothing.
      if (locked && attempt < attempts) { await new Promise(r => setTimeout(r, delayMs * attempt)); continue; }
      return { error: locked
        ? `Something is using the species' files. Close File Explorer / Finder windows or image viewers showing it, pause OneDrive syncing for it if applicable, and try again. (${err.code}: ${speciesDir})`
        : err.message };
    }
  }
  // The species is gone for the user now; a failure here only leaves the
  // renamed folder behind, and the caller reports its path.
  try { fs.rmSync(trashDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 300 }); }
  catch (err) {
    console.warn(`[IRIS] Could not remove ${trashDir}: ${err.message}`);
    return { ok: true, leftover: trashDir };
  }
  return { ok: true };
}

// How to reach a `leftover` folder from removeSpeciesFolder(). Same wording as
// leftoverNote() in renderer.js.
function leftoverNote(dir) {
  return `You can delete this folder yourself. Finder hides it because its name starts with a dot, so paste this path into Finder's Go > Go to Folder (Cmd+Shift+G) or File Explorer's address bar:\n${dir}`;
}

// Forgets a species in the database: its rows, its stored options and its
// links to GBIF library rows, in one transaction, so its library images return
// to the GBIF selection. The library rows and their files stay. A row kept
// only as a citation (its library image was removed) has no file to show
// there; "Add to Library" imports its image again.
function forgetSpecies(user, rootDir, speciesName) {
  db.transaction(() => {
    db.deleteSpeciesRows(user.id, speciesName, rootDir);
    db.deleteSpeciesOptions(user.id, rootDir, speciesName);
    db.unlinkGbifSpecies(user.id, rootDir, speciesName);
  });
}

// Folder first, then the DB rows, so a failed delete never leaves a folder
// that the app has forgotten about.
handleApp("delete-species", async (_e, rootDir, speciesName) => {
  try {
    const user = requireUser();
    if (typeof rootDir !== "string" || typeof speciesName !== "string" || !rootDir || !speciesName) {
      return { error: `Not a species folder name: ${speciesName}` };
    }
    if (!db.getSpeciesByName(user.id, speciesName, rootDir)) return { error: `Species not found: ${speciesName}` };

    // A name that is not one folder directly in rootDir (older versions
    // allowed "/"), or an output root that is gone: forget the species
    // without touching the disk.
    const speciesDir = speciesDirIn(rootDir, speciesName);
    if (!speciesDir || !fs.existsSync(rootDir)) {
      forgetSpecies(user, rootDir, speciesName);
      return { ok: true, folderUntouched: true };
    }

    const removed = await removeSpeciesFolder(speciesDir);
    if (removed.error) return removed;
    forgetSpecies(user, rootDir, speciesName);
    return removed;
  } catch (err) {
    return { error: err.message };
  }
});

handleApp("get-output-root",    () => loadSettings().outputRoot || "");
handleApp("set-output-root",    (_e, v) => { const s=loadSettings(); s.outputRoot=v; saveSettings(s); return true; });
handleApp("get-api-key",       () => loadSettings().geminiApiKey   || "");
handleApp("get-auth-token",    () => loadSettings().authToken       || "");
handleApp("set-api-key",       (_e, v) => { const s=loadSettings(); s.geminiApiKey  =v; saveSettings(s); return true; });
handleApp("set-auth-token",    (_e, v) => { const s=loadSettings(); s.authToken      =v; saveSettings(s); return true; });

// VoucherVision + Red List option blocks (defaults merged so the UI always has
// a full set of fields to show/edit).
handleApp("get-vv-settings",      () => ({ ...VV_DEFAULTS, ...(loadSettings().vouchervision || {}) }));
handleApp("set-vv-settings",      (_e, partial) => {
  const s = loadSettings();
  s.vouchervision = { ...VV_DEFAULTS, ...(s.vouchervision || {}), ...(partial || {}) };
  saveSettings(s); return true;
});
handleApp("get-redlist-settings", () => ({ ...REDLIST_DEFAULTS, ...(loadSettings().redlist || {}) }));
handleApp("set-redlist-settings", (_e, partial) => {
  const s = loadSettings();
  s.redlist = { ...REDLIST_DEFAULTS, ...(s.redlist || {}), ...(partial || {}) };
  saveSettings(s); return true;
});

// Electron 43 and later open a file dialog in Downloads unless it is given a
// defaultPath, so the app remembers (in settings.json) where each kind of
// dialog was last used. dialogStartDir() returns that folder, or the fallback,
// when it still exists.
function dialogStartDir(key, fallback) {
  for (const dir of [(loadSettings().dialogDirs || {})[key], fallback]) {
    try { if (typeof dir === "string" && dir && fs.statSync(dir).isDirectory()) return dir; } catch (_) {}
  }
  return undefined;
}
function rememberDialogDir(key, dir) {
  const s = loadSettings();
  s.dialogDirs = { ...(s.dialogDirs || {}), [key]: dir };
  saveSettings(s);
}

// ── IPC: browse-for-folder (generic folder picker) ────────────────────────────
// Opens at the folder picked last time, or at the output root.
handleApp("browse-for-folder", async () => {
  const startDir = dialogStartDir("folder", loadSettings().outputRoot);
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"], title: "Select folder",
    ...(startDir ? { defaultPath: startDir } : {}),
  });
  if (result.canceled || !result.filePaths.length) return null;
  rememberDialogDir("folder", result.filePaths[0]);
  return result.filePaths[0];
});

// ── IPC: create-species ───────────────────────────────────────────────────────
// Device names Windows reserves, also with an extension ("CON", "nul.txt").
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(\.|$)/i;

// The folder name for a species display name (trimmed, runs of whitespace
// become "_"), or { error } when it cannot name a folder directly inside the
// output root on macOS, Windows and Linux. Names starting with "." or "_" are
// kept for hidden and app folders such as "_gbif", which folder scans skip.
function speciesFolderName(displayName) {
  const name = typeof displayName === "string" ? displayName.trim() : "";
  if (!name) return { error: "Please enter a species name." };
  const folderName = name.replace(/\s+/g, "_");
  if (/[\/\\:*?"<>|\p{Cc}]/u.test(folderName)) {
    return { error: 'A species name cannot contain / \\ : * ? " < > | or control characters.' };
  }
  if (/^[._]/.test(folderName)) return { error: 'A species name cannot start with "." or "_".' };
  if (/[. ]$/.test(folderName)) return { error: "A species name cannot end with a dot or a space." };
  if (WINDOWS_RESERVED_NAME.test(folderName)) return { error: `"${name}" is a reserved name on Windows. Please choose another name.` };
  return { folderName };
}

// Creates species `displayName` in rootDir: its folder and pics/ folder, the
// files addFiles(picsDir) puts there, then its DB rows. A name that matches an
// existing species or folder, in any letter case, is refused before anything
// is created. On any later failure the folder this call created and any row
// it wrote are removed again and { error } is returned, so addFiles must only
// copy into picsDir, never move a user's files there.
async function createSpeciesFolder(user, rootDir, displayName, addFiles) {
  const checked = speciesFolderName(displayName);
  if (checked.error) return checked;
  const { folderName } = checked;
  const speciesDir = path.join(rootDir, folderName);
  const exists = { error: `"${displayName.trim()}" already exists. Please delete it first before creating a new entry with the same name.`, exists: true };

  // Case-insensitive, so case-sensitive file systems (Linux) never get two
  // species that differ only in letter case.
  const key   = n => n.normalize("NFC").toLowerCase();
  const taken = n => key(n) === key(folderName);
  if (db.getAllSpecies(user.id, rootDir).some(r => taken(r.name))) return exists;
  const onDisk = (fs.existsSync(rootDir) && fs.readdirSync(rootDir).find(taken))
    || (fs.existsSync(speciesDir) && folderName);
  if (onDisk) {
    // For example left by a run that was interrupted, or made before sign-in.
    return { error: `A folder named "${onDisk}" already exists in the output folder, but it is not in your species list. Choose a different name, or move that folder out of the output folder first.` };
  }

  fs.mkdirSync(rootDir, { recursive: true });
  // Not recursive, so it throws unless this call creates the folder.
  try { fs.mkdirSync(speciesDir); }
  catch (err) { if (err.code === "EEXIST") return exists; throw err; }

  try {
    const picsDir = path.join(speciesDir, "pics");
    fs.mkdirSync(picsDir);
    await addFiles(picsDir);
    const row = db.upsertSpecies({
      userId: user.id,
      name: folderName,
      displayName: displayName.trim(),
      rootDir,
      specimenCount: 0,
      hasSummary: false,
    });
    db.upsertPics(row.id, scanPics(rootDir, folderName));
    return { ok: true, folderName, speciesDir, rootDir };
  } catch (err) {
    // Don't leave a half-made species. The name was free above, so the folder
    // and rows removed here are only the ones this call made. Once renamed
    // away, the folder no longer blocks the name, even if it cannot be removed.
    try { db.deleteSpeciesRows(user.id, folderName, rootDir); } catch (_) {}
    const removed = await removeSpeciesFolder(speciesDir);
    if (removed.error) {
      return { error: `${err.message} — a partial folder was left at ${speciesDir}. Delete it in Finder or File Explorer before using this name again.` };
    }
    if (removed.leftover) {
      return { error: `${err.message} — some copied files could not be removed. ${leftoverNote(removed.leftover)}` };
    }
    return { error: err.message };
  }
}

// opts.mode: how the species' images are transcribed, "gemini" (the default)
// or "ocr"; stored for the species once it exists.
handleApp("create-species", async (_e, speciesName, imagePaths, opts) => {
  try {
    const user       = requireUser();
    const mode       = transcribeMode(opts);
    if (!mode) return { error: "Unknown transcription mode." };
    const settings   = loadSettings();
    const outputRoot = settings.outputRoot;
    if (!outputRoot) return { error: "No output root folder set. Add it in Settings." };

    const created = await createSpeciesFolder(user, outputRoot, speciesName, async picsDir => {
      for (const src of imagePaths) {
        fs.copyFileSync(src, path.join(picsDir, path.basename(src)));
      }
    });
    if (created.ok) storeSpeciesMode(user, created.rootDir, created.folderName, mode);
    return created;
  } catch (err) {
    return { error: err.message };
  }
});

// ── IPC: open-external ───────────────────────────────────────────────────────
handleApp("open-external", (_e, url) => shell.openExternal(url));

// ── IPC: load-output-root ─────────────────────────────────────────────────────
// Returns only species that belong to the current user.
// Does NOT auto-register every folder on disk — species are created explicitly
// via create-species or by the first user who opened a folder.
handleApp("load-output-root", async () => {
  try {
    const user     = requireUser();
    const settings = loadSettings();
    const rootDir  = settings.outputRoot;
    if (!rootDir || !fs.existsSync(rootDir)) return { error: "Output root not set or not found." };

    // Only sync species already belonging to this user — refresh their file state
    const existing = db.getAllSpecies(user.id, rootDir);
    for (const row of existing) {
      const dirPath = path.join(rootDir, row.name);
      if (!fs.existsSync(dirPath)) continue;
      const hasSummary    = summaryExists(rootDir, row.name);
      const specimenCount = fs.readdirSync(dirPath)
        .filter(f => f.endsWith(".json") && !f.startsWith("red_list_summary")).length;
      const updatedRow = db.upsertSpecies({ userId: user.id, name: row.name, displayName: row.display_name, rootDir, specimenCount, hasSummary });
      if (hasSummary && !row.summary_text) {
        try {
          const data = readSummaryFile(rootDir, row.name);
          if (data) db.updateSummary(user.id, row.name, rootDir, data);
        } catch (_) {}
      }
      db.upsertSpecimens(updatedRow.id, scanSpecimens(rootDir, row.name));
      db.upsertPics(updatedRow.id, scanPics(rootDir, row.name));
    }

    const species = db.getAllSpecies(user.id, rootDir).map(r => ({
      name: r.name, displayName: r.display_name,
      hasSummary: r.has_summary === 1, specimenCount: r.specimen_count,
    }));

    return { rootDir, species };
  } catch (err) {
    return { error: err.message };
  }
});

// ── IPC: pipeline (Red List summaries) ────────────────────────────────────────
// Native Gemini HTTP path (gemini-client.js). Emits the "pipeline-event"
// messages the renderer consumes.
handleApp("run-pipeline", async (_e, rootDir, speciesName, language) => {
  if (activeRun) return { error: "Pipeline already running." };
  const settings = loadSettings();
  if (!settings.geminiApiKey) return { error: "No API key set. Add your Gemini API key in Settings." };
  try { await runRedlistNative(rootDir, speciesName || null, language || "English"); return { ok: true }; }
  catch (err) { return { error: err.message }; }
});

handleApp("cancel-pipeline", () => {
  if (activeRun) { activeRun.cancel = true; try { activeRun.controller.abort(); } catch (_) {} return true; }
  return false;
});

// ── IPC: copy-images-to-pics ──────────────────────────────────────────────────
// Adds images to an existing species, like create-species does for a new one.
// Only files whose name (stem) already has a transcription result (<stem>.json)
// are skipped, so re-adding never overwrites an image behind an existing result;
// anything without a result is copied and gets transcribed on the next run.
handleApp("copy-images-to-pics", async (_e, rootDir, speciesName, imagePaths) => {
  try {
    const speciesDir = path.join(rootDir, speciesName);
    const picsDir    = path.join(speciesDir, "pics");
    if (!fs.existsSync(picsDir)) fs.mkdirSync(picsDir, { recursive: true });

    const transcribed = new Set(
      fs.readdirSync(speciesDir).filter(f => f.endsWith(".json") && !f.startsWith("red_list_summary")).map(stemOf)
    );

    const copied = [], skipped = [];
    for (const src of imagePaths) {
      const name = path.basename(src);
      if (transcribed.has(stemOf(name))) { skipped.push(name); continue; }
      fs.copyFileSync(src, path.join(picsDir, name));
      copied.push(name);
    }
    // An image OCR found no text in gets read again (a converted format from
    // its existing .jpg copy, see NO_TEXT_LIST).
    if (copied.length) { try { unmarkNoText(speciesDir, copied.map(stemOf)); } catch (_) {} }
    return { ok: true, copied, skipped };
  } catch (err) {
    return { error: err.message };
  }
});

// ── IPC: pick-images ──────────────────────────────────────────────────────────
// Opens at the folder images were picked from last time.
handleApp("pick-images", async () => {
  const startDir = dialogStartDir("images");
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select images",
    properties: ["openFile", "multiSelections"],
    filters: [{ name: "Images", extensions: ["jpg","jpeg","png","webp","tif","tiff","jfif","bmp","heic","heif","jp2"] }],
    ...(startDir ? { defaultPath: startDir } : {}),
  });
  if (result.canceled || !result.filePaths.length) return [];
  rememberDialogDir("images", path.dirname(result.filePaths[0]));
  return result.filePaths;
});

// ── IPC: run-voucher-pipeline ─────────────────────────────────────────────────
// Native path: vouchervision-emulator/ (default) or the remote VoucherVisionGO
// client, or in mode "ocr" Tesseract on this computer. Emits the
// "voucher-event" messages the renderer consumes
// (start / processing / complete / error / done / closed).

const OCR_BACKEND_LABEL = "Tesseract OCR (English, on this computer)";

const VV_MIME = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".tif": "image/tiff", ".tiff": "image/tiff",
  ".jfif": "image/jpeg", ".heic": "image/heic", ".heif": "image/heif",
};

// Drop the huge base64 collage blobs before writing the response to disk — the
// main app displays the pics/ images directly and never uses the VV collages.
function stripVvBase64(dict) {
  const copy = { ...dict };
  if (copy.collage_info && typeof copy.collage_info === "object") {
    const { base64image_input_resized, base64image_text_collage, ...rest } = copy.collage_info;
    copy.collage_info = { ...rest, base64_stripped: true };
  }
  return copy;
}

// mode "gemini": the emulator or the server, as configured; mode "ocr": one
// image at a time with Tesseract, no key, token or network needed.
async function runVoucherNative(rootDir, speciesName, { mode = "gemini" } = {}) {
  const send = (msg) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("voucher-event", msg); };
  const ocr = mode === "ocr";
  const settings = loadSettings();
  const vv = buildVvConfig(settings);
  const useEmulator = vv.backend !== "remote";
  const emulatorCfg = useEmulator ? buildEmulatorConfig(vv) : null;

  if (ocr) {
    // Tesseract reads on this computer: nothing to check.
  } else if (useEmulator) {
    if (!vv.geminiApiKey) { send({ event: "fatal", message: "No Gemini API key set. Add it in Settings." }); send({ event: "closed", code: 1 }); return; }
  } else {
    if (!vv.apiKey)      { send({ event: "fatal", message: "No VoucherVision auth token set (authToken in settings.json)." }); send({ event: "closed", code: 1 }); return; }
    if (!vv.apiBaseUrl)  { send({ event: "fatal", message: "No VoucherVision server URL set (vouchervision.apiBaseUrl in settings)." }); send({ event: "closed", code: 1 }); return; }
  }
  const backendLabel = ocr ? OCR_BACKEND_LABEL
    : useEmulator ? `local emulator (${vv.engines} → ${vv.llmModel})` : "VoucherVisionGO server";

  const speciesDir = path.join(rootDir, speciesName);
  const picsDir    = path.join(speciesDir, "pics");
  if (!fs.existsSync(picsDir)) { send({ event: "fatal", message: `No pics/ folder found in ${speciesName}.` }); send({ event: "closed", code: 1 }); return; }

  if (!fs.readdirSync(picsDir).some(f => IMG_EXTS.includes(path.extname(f).toLowerCase()))) {
    send({ event: "fatal", message: `No images found in ${picsDir}` }); send({ event: "closed", code: 1 }); return;
  }

  const run = { type: "vv", cancel: false, controller: new AbortController() };
  activeRun = run;

  // TIFF / BMP / HEIC / JPEG 2000 get a <stem>.jpg copy that is transcribed instead.
  send({ event: "progress", status: "start", message: "Preparing images…" });
  let images;
  try {
    images = await imageNormalize.normalizePics(picsDir, IMG_EXTS, {
      onWarn:      (message) => send({ event: "progress", status: "warn", message }),
      onConverted: (from, to) => send({ event: "log", message: `Converted ${from} → ${to}` }),
    });
  } catch (err) {
    images = [];
    send({ event: "progress", status: "warn", message: `Could not prepare images: ${err.message}` });
  }
  if (!images.length) {
    activeRun = null;
    send({ event: "fatal", message: "No usable images after processing." }); send({ event: "closed", code: 1 }); return;
  }

  // Images that already have a <stem>.json were transcribed on an earlier run
  // (or before more images were added): leave them alone.
  const already = images.filter(img => fs.existsSync(path.join(speciesDir, `${path.basename(img, path.extname(img))}.json`)));
  const skipped = already.length;
  images = images.filter(img => !already.includes(img));
  if (skipped) send({ event: "log", message: `Skipping ${skipped} already-transcribed image(s).` });
  // OCR found no text in these on an earlier run (see markNoText).
  const noText = ocr ? noTextStems(speciesDir) : new Set();
  const blank  = images.filter(img => noText.has(stemOf(img))).length;
  if (blank) {
    images = images.filter(img => !noText.has(stemOf(img)));
    send({ event: "log", message: `Skipping ${blank} image(s) in which OCR found no text before.` });
  }
  if (!images.length && !skipped) {
    // Only images OCR found no text in before, and nothing transcribed: not a
    // success (the species has no records), so the panel offers no summary.
    activeRun = null;
    send({ event: "error", message: `OCR found no text in any of the ${blank} image(s) before. Try Transcribe labels (Gemini) on the species page.` });
    send({ event: "closed", code: 1 });
    return;
  }
  if (!images.length) {
    activeRun = null;
    send({ event: "progress", status: "complete", message: blank
      ? `Nothing new to process: ${skipped} image(s) already transcribed, ${blank} with no text found before.`
      : `All ${skipped} image(s) are already transcribed — nothing new to process.` });
    send({ event: "done", succeeded: 0, failed: 0 });
    send({ event: "closed", code: 0 });
    return;
  }

  // OCR: one Tesseract worker for the run. Cancel stops it at once, and it is
  // stopped when the run ends, however it ends. It never falls back to the network.
  let engine = null;
  if (ocr && !run.cancel) {
    send({ event: "log", message: "Starting Tesseract OCR…" });
    engine = ocrTesseract.createOcrEngine({ cacheDir: path.join(app.getPath("userData"), "tessdata") });
    const stop = () => { engine.terminate(); };
    if (run.controller.signal.aborted) stop();
    else run.controller.signal.addEventListener("abort", stop, { once: true });
    try {
      await engine.ready;
    } catch (err) {
      await engine.terminate();
      activeRun = null;
      if (!run.cancel) send({ event: "fatal", message: `Could not start Tesseract: ${err.message}` });
      send({ event: "closed", code: 1 });
      return;
    }
  }

  // Emulator: every image is launched at once; two shared limiters gate the
  // stages (resize ×prepConcurrency, Gemini calls ×geminiConcurrency) so OCR
  // calls for early images overlap with resizing of later ones.
  let n;
  if (ocr) {
    n = 1; // strictly one image at a time
  } else if (useEmulator) {
    const prepN   = Math.max(1, Math.min(vv.prepConcurrency || 4, images.length));
    const geminiN = Math.max(1, Math.min(vv.geminiConcurrency || 4, images.length));
    emulatorCfg.prepLimit   = vvEmulator.createLimiter(prepN);
    emulatorCfg.geminiLimit = vvEmulator.createLimiter(geminiN);
    n = images.length;
  } else {
    n = Math.min(vv.concurrency || 4, images.length);
  }
  // Every progress event from here on carries current/total for the panel's
  // spinner, "n / m" counter and progress bar.
  send({ event: "progress", status: "start", message: `Processing ${images.length} image(s)…`, current: 0, total: images.length });
  send({ event: "log", message: `Backend: ${backendLabel}` });
  send({ event: "progress", status: "processing", message: ocr
    ? `Reading the text in ${images.length} image(s) on this computer…`
    : `Transcribing ${images.length} image(s) with Gemini — this may take a few minutes…`, current: 0, total: images.length });

  let ok = 0, fail = 0;
  const total = images.length;
  const finished = () => ok + fail;
  const cursor = { i: 0 };
  const worker = async () => {
    while (!run.cancel) {
      const idx = cursor.i++;
      if (idx >= images.length) break;
      const img  = images[idx];
      const stem = path.basename(img, path.extname(img));
      // Remote and OCR: one image per worker, so announce each. Emulator: all are queued at once,
      // so only the per-image completion lines below are emitted.
      if (ocr || !useEmulator) send({ event: "progress", status: "processing", message: `[${idx + 1}/${total}] ${img}`, current: finished(), total });
      if (ocr) {
        try {
          const imgPath = path.join(picsDir, img);
          // Upright and at most 16 MP; an image that had to be turned or scaled
          // is sent without EXIF, so Tesseract cannot turn it again.
          const { text } = await engine.recognize(ocrTesseract.imageForOcr(await fs.promises.readFile(imgPath)));
          if (!text) {
            fail++;
            send({ event: "progress", status: "warn", message: `${img}: no text recognized`, current: finished(), total });
            try { markNoText(speciesDir, img); }
            catch (err) { send({ event: "log", message: `Could not record that ${img} has no text (${err.message}).` }); }
            continue;
          }
          const out = { filename: img, transcription_engine: ocrTesseract.ENGINE_NAME, ocr: text, formatted_json: {} };
          fs.writeFileSync(path.join(speciesDir, `${stem}.json`), JSON.stringify(out, null, 2));
          ok++;
          send({ event: "progress", status: "processing", message: `[${finished()}/${total}] ${img} — done ✓`, current: finished(), total });
        } catch (err) {
          if (run.cancel) break;
          fail++;
          send({ event: "progress", status: "warn", message: `${img}: could not read the text (${err.message})`, current: finished(), total });
        }
        continue;
      }
      try {
        const imgPath = path.join(picsDir, img);
        const mimeType = VV_MIME[path.extname(img).toLowerCase()] || "application/octet-stream";
        const file = useEmulator
          ? { bytes: () => fs.promises.readFile(imgPath), filename: img, mimeType }  // read lazily inside the prep limiter
          : { bytes: fs.readFileSync(imgPath), filename: img, mimeType };
        const result = useEmulator
          ? await vvEmulator.processImage(file, emulatorCfg, run.controller.signal)
          : await vvClient.submit(vv, file, run.controller.signal);
        // Normalise formatted_json to an object (server may return a JSON string)
        // and write a per-image <stem>.json in the shape scanSpecimens() reads.
        let fmt = result.formatted_json;
        if (typeof fmt === "string") { try { fmt = JSON.parse(fmt); } catch (_) { /* leave */ } }
        const out = {
          ...stripVvBase64(result),
          filename: img,
          formatted_json: (fmt && typeof fmt === "object") ? fmt : {},
          ocr: typeof result.ocr === "string" ? result.ocr : (result.ocr == null ? "" : String(result.ocr)),
        };
        fs.writeFileSync(path.join(speciesDir, `${stem}.json`), JSON.stringify(out, null, 2));
        ok++;
        send({ event: "progress", status: "processing", message: `[${finished()}/${total}] ${img} — done ✓`, current: finished(), total });
      } catch (err) {
        if (run.cancel) break;
        fail++;
        const message = geminiClient.friendlyGeminiError(err, { model: vv.llmModel, filename: img });
        send({ event: "progress", status: "warn", message, current: finished(), total });
        // The service's own words, muted under the friendly line (keys removed).
        const detail = geminiClient.errorDetail(err, [vv.geminiApiKey, vv.apiKey]);
        if (detail && !message.includes(detail)) send({ event: "log", message: detail });
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: n }, () => worker()));
  } finally {
    if (engine) await engine.terminate(); // no worker thread outlives the run
  }

  activeRun = null;
  // The renderer logs "cancelled" itself; just close the stream.
  if (run.cancel) { send({ event: "closed", code: 1 }); return; }
  if (ok === 0 && skipped === 0) {
    // Nothing transcribed, ever (cleanup). The renderer deletes the species only
    // if it created it for this run; otherwise it keeps it and its images.
    send({ event: "progress", status: "complete", message: ocr
      ? `No text could be read (${fail} failed).`
      : `No specimens could be transcribed (${fail} failed).` });
    send({ event: "done", succeeded: 0, failed: fail, cleanup: true });
    send({ event: "closed", code: 0 });
    return;
  }
  if (ok === 0) {
    // Only the newly added images failed; the species keeps its earlier specimens.
    send({ event: "error", message: ocr
      ? `No text could be read in the new images (${fail} failed).`
      : `No new specimens could be transcribed (${fail} failed).` });
    send({ event: "closed", code: 1 });
    return;
  }
  send({ event: "progress", status: "complete", message: ocr
    ? `Done — text read in ${ok}/${total} ${skipped ? "new " : ""}image(s)${fail ? `, ${fail} failed` : ""}`
    : `Done — ${ok}/${total} ${skipped ? "new " : ""}specimen(s) transcribed successfully${fail ? `, ${fail} failed` : ""}`, current: total, total });
  send({ event: "done", succeeded: ok, failed: fail });
  send({ event: "closed", code: 0 });
}

// opts.mode: "gemini" or "ocr"; OCR needs no key or token. Without a mode the
// species' own mode is used (see speciesMode). A mode asked for is stored for
// the species, so a choice made in the retry box sticks for later runs such as
// Add Images. With opts.keepMode (the box offered Gemini only, for images OCR
// found no text in) the species keeps its own mode instead.
handleApp("run-voucher-pipeline", async (_e, rootDir, speciesName, opts) => {
  if (activeRun) return { error: "A pipeline is already running." };
  const user  = requireUser();
  const asked = requestedMode(opts);
  if (asked === null) return { error: "Unknown transcription mode." };
  const mode  = speciesMode(user, rootDir, speciesName, asked);
  if (mode === "gemini") {
    const settings = loadSettings();
    const vv = buildVvConfig(settings);
    if (vv.backend === "remote") {
      if (!settings.authToken) return { error: "No VoucherVision auth token set (authToken in settings.json)." };
    } else if (!settings.geminiApiKey) {
      return { error: "No Gemini API key set. Add it in Settings." };
    }
  }
  // A kept mode is stored too, so this run's results cannot change it when
  // nothing was stored (see resolveTranscribeMode).
  if (asked) storeSpeciesMode(user, rootDir, speciesName, opts.keepMode === true ? speciesMode(user, rootDir, speciesName) : asked);
  try { await runVoucherNative(rootDir, speciesName, { mode }); return { ok: true }; }
  catch (err) { return { error: err.message }; }
});

// ── IPC: GBIF import ──────────────────────────────────────────────────────────
// Follows the app convention: resolve the user via requireUser(), pass the
// renderer's current rootDir as the library scope, and convert thrown errors to
// { error } objects (never throw across IPC). setCapture is a main-process-only
// toggle for silent attachment-download capture.
handleApp("gbif:setCapture", (_e, on) => { gbifCapture.setCapturing(!!on); return { ok: true }; });

handleApp("gbif:getOccurrence", async (_e, rootDir, ref) => {
  try { return await gbifService.getOccurrence(requireUser(), rootDir, ref); }
  catch (err) { return { error: err.message }; }
});

handleApp("gbif:saveImport", async (_e, rootDir, ref, imageData) => {
  try { return await gbifService.saveImport(requireUser(), rootDir, ref, imageData); }
  catch (err) { return { error: err.message }; }
});

handleApp("gbif:list", async (_e, rootDir) => {
  try { return await gbifService.list(requireUser(), rootDir); }
  catch (err) { return { error: err.message }; }
});

handleApp("gbif:remove", async (_e, id) => {
  try { return gbifService.remove(requireUser(), id); }
  catch (err) { return { error: err.message }; }
});

// Removes library rows from the GBIF selection (hidden = true) or puts them back.
handleApp("gbif:setHidden", async (_e, rootDir, sourceIds, hidden) => {
  try { return gbifService.setHidden(requireUser(), rootDir, sourceIds, hidden); }
  catch (err) { return { error: err.message }; }
});

// Creates species `name` in rootDir, the output folder the GBIF Library
// belongs to (the renderer's state.rootDir), from library rows `sourceIds`.
// Their images are copied (never linked or moved) into its pics/, the rows are
// linked to it, which takes them out of the selection, and
// vv_run/gbif_sources.json records where each image came from. Nothing is
// created when none of the rows can be copied, and createSpeciesFolder()
// removes the new species again if copying fails. Returns
// { ok, folderName, displayName, rootDir, copied, missing, warnings }, where
// `copied` is a count and `missing` lists { sourceId, reason } for the rows
// that were left out. Rows left out for their bytes (GIF, not an image;
// marked `unusable`) are marked so in the database, which takes them out of
// the selection without counting them as removed by the user, so they are
// not offered back; their files and citations stay.
async function createGbifProject(user, rootDir, name, sourceIds) {
  if (typeof rootDir !== "string" || !path.isAbsolute(rootDir)) {
    return { error: "No output folder is open. Please set an output folder in Settings first." };
  }
  const named = speciesFolderName(name);
  if (named.error) return named;
  const reasons = missing => [...new Set(missing.map(m => m.reason))].slice(0, 3).join(" ");
  const markUnusable = missing => {
    const ids = missing.filter(m => m.unusable).map(m => m.sourceId);
    if (ids.length) db.setGbifUnusable(user.id, ids, true);
  };

  const plan = gbifService.checkCopyable(user, rootDir, sourceIds);
  if (!plan.copyable.length) {
    try { markUnusable(plan.missing); } catch (_) { /* the selection stays as it was */ }
    return { error: `None of the selected images can be used, so nothing was created. ${reasons(plan.missing)}`, missing: plan.missing };
  }

  let copy = null;
  const created = await createSpeciesFolder(user, plan.root, name, async picsDir => {
    copy = await gbifService.copyIntoSpecies(user, plan.root, plan.copyable, picsDir);
    if (!copy.copied.length) {
      throw new Error(`None of the selected images could be copied, so nothing was created. ${reasons(copy.missing)}`);
    }
  });
  // This flow cannot add images to an existing species, so never advise
  // deleting it.
  if (created.exists) {
    return { error: `A species named "${name.trim()}" already exists. Choose a different name; images from the GBIF selection go into a new species.` };
  }
  if (created.error) return created;
  storeSpeciesMode(user, created.rootDir, created.folderName, "gemini");

  const warnings = [];
  try {
    db.transaction(() => {
      for (const c of copy.copied) db.linkGbifToSpecies(user.id, plan.root, c.sourceId, created.folderName, c.fileName);
      db.setGbifHidden(user.id, copy.copied.map(c => c.sourceId), false);
      markUnusable([...plan.missing, ...copy.missing]);
    });
  } catch (err) {
    warnings.push(`The images were copied, but they could not be marked as used, so they still show in the selection (${err.message}).`);
  }
  try { gbifService.writeSpeciesSources(user, created.speciesDir, copy.copied); }
  catch (err) {
    warnings.push(`The list of image sources (vv_run/gbif_sources.json) could not be written (${err.message}).`);
  }
  return {
    ok: true, folderName: created.folderName, displayName: name.trim(), rootDir: created.rootDir,
    copied: copy.copied.length, missing: [...plan.missing, ...copy.missing], warnings,
  };
}

handleApp("gbif:createProject", async (_e, rootDir, name, sourceIds) => {
  try { return await createGbifProject(requireUser(), rootDir, name, sourceIds); }
  catch (err) { return { error: err.message }; }
});

handleApp("gbif:enumerateSearch", async (_e, rootDir, searchUrl, opts) => {
  try { return await gbifService.enumerateSearch(requireUser(), rootDir, searchUrl, opts || {}); }
  catch (err) { return { error: err.message }; }
});

handleApp("gbif:bookmark", async (_e, rootDir, url, label) => {
  try { return gbifService.bookmarkSearch(requireUser(), rootDir, url, label); }
  catch (err) { return { error: err.message }; }
});

handleApp("gbif:bookmarks", async (_e, rootDir) => {
  try { return gbifService.listBookmarks(requireUser(), rootDir); }
  catch (err) { return { error: err.message }; }
});

handleApp("gbif:removeBookmark", async (_e, id) => {
  try { return gbifService.removeBookmark(requireUser(), id); }
  catch (err) { return { error: err.message }; }
});
