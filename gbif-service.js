/*
 * GBIF import service (main process).
 *
 * The renderer's GBIF tab embeds gbif.org in a <webview>. GBIF sits behind
 * Cloudflare bot-detection, and — critically — occurrence images are NOT hosted
 * by GBIF but by the publishing institutions (e.g. ngpherbaria.org). A
 * server-side fetch of those images looks like a bot and gets blocked. So the
 * IMAGE bytes must be pulled through the user's real browser session inside the
 * webview (which has already cleared Cloudflare and carries the right
 * cookies/headers) — the renderer navigates a hidden webview to the image URL,
 * reads the bytes with a same-origin fetch, and hands them to saveImport().
 *
 * This service only ever talks to GBIF's open JSON API (api.gbif.org), which is
 * not behind the challenge and never touches the institution's image host:
 *   getOccurrence()  → media identifier (image URL) + citation + metadata
 *   saveImport()     → re-fetch authoritative metadata, take the browser-fetched
 *                      image bytes, save the file + a GBIF library row
 *
 * Ported from IRIS_Electron/src/server/services/gbif-service.js, rewired to this
 * app's sql.js `database.js` and the filesystem (no projects/sources, no sharp).
 * GBIF data is scoped to the current output-root folder (`rootDir`) + user — a
 * shared "library" per output folder, the analog of the source app's project.
 */

const fs   = require("fs");
const path = require("path");
const db   = require("./database");
const imageNormalize = require("./image-normalize");

const GBIF_API = "https://api.gbif.org/v1";
const OCC_BASE = "https://gbif.org/occurrence";
const MAX_IMAGE_BYTES = 60 * 1024 * 1024; // 60 MB safety cap
const FETCH_TIMEOUT_MS = 30000;
const GBIF_DIRNAME = "_gbif"; // subfolder of rootDir where images are stored

// Accept a bare id, a gbif.org/occurrence/{id} URL, or a search URL carrying
// entity=o_{id} (the gallery's "selected occurrence" param).
function parseOccurrenceId(ref) {
  if (ref == null) return null;
  const s = String(ref).trim();
  if (/^\d+$/.test(s)) return s;
  let m = s.match(/occurrence\/(\d+)/);
  if (m) return m[1];
  m = s.match(/[?&]entity=o_(\d+)/);
  if (m) return m[1];
  return null;
}

async function fetchJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: ctl.signal });
    if (!res.ok) throw new Error(`GBIF request failed (${res.status}).`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Pick the best image media entry from a GBIF occurrence.
function pickImageUrl(occ) {
  const media = Array.isArray(occ.media) ? occ.media : [];
  const img = media.find(m => m && m.identifier && /image/i.test(m.type || ""))
    || media.find(m => m && m.identifier);
  return img ? img.identifier : null;
}

// Fetch occurrence (+ its dataset for the citation) and flatten to the fields
// we store / preview. The citation matches gbif.org's "please cite" box:
//   <dataset citation text> <occurrence URL>
async function fetchMeta(id) {
  const occ = await fetchJson(`${GBIF_API}/occurrence/${id}`);
  const imageUrl = pickImageUrl(occ);
  const occurrenceUrl = `${OCC_BASE}/${id}`;

  let datasetTitle = "", datasetDoi = "", citationText = "";
  if (occ.datasetKey) {
    try {
      const ds = await fetchJson(`${GBIF_API}/dataset/${occ.datasetKey}`);
      datasetTitle = ds.title || "";
      datasetDoi = ds.doi || "";
      citationText = (ds.citation && ds.citation.text) || "";
    } catch (_) { /* citation stays minimal */ }
  }
  const citation = citationText ? `${citationText} ${occurrenceUrl}` : occurrenceUrl;

  return {
    occ,
    meta: {
      gbif_id: id,
      occurrence_url: occurrenceUrl,
      image_url: imageUrl,
      has_image: !!imageUrl,
      citation,
      scientific_name: occ.scientificName || null,
      dataset_key: occ.datasetKey || null,
      dataset_title: datasetTitle || null,
      dataset_doi: datasetDoi || null,
      catalog_number: occ.catalogNumber || null,
      country: occ.country || null,
      latitude: occ.decimalLatitude ?? null,
      longitude: occ.decimalLongitude ?? null,
    },
  };
}

function requireRoot(rootDir) {
  if (!rootDir || !String(rootDir).trim()) {
    throw new Error("No output folder is open. Please set an output folder in Settings first.");
  }
  return String(rootDir);
}

/*
 * Preview an occurrence before importing: returns the flattened metadata AND
 * the image URL the renderer must download through the browser. `ref` may be an
 * id, occurrence URL, or a gallery URL with entity=o_{id}.
 */
async function getOccurrence(user, rootDir, ref) {
  const root = requireRoot(rootDir);
  const id = parseOccurrenceId(ref);
  if (!id) {
    throw new Error("No GBIF occurrence selected. Open a specimen on GBIF (click an image), then Add.");
  }
  const { meta } = await fetchMeta(id);
  const existing = db.findGbifByGbifId(user.id, root, id);
  // A row kept only as a citation (its library file was removed), or whose
  // library file was deleted outside the app, can be imported again.
  return { ...meta, duplicate: hasLibraryFile(existing) };
}

/*
 * Commit an import. The image bytes were downloaded by the renderer THROUGH THE
 * WEBVIEW (browser session), so this never fetches the institution's image
 * host. Metadata is re-fetched from api.gbif.org so what we store is
 * authoritative (not whatever the renderer passed). Idempotent per library.
 * A row kept only as a citation (Remove of an image a species used) gets its
 * library file back and keeps its citation.
 */
async function saveImport(user, rootDir, ref, imageData) {
  const root = requireRoot(rootDir);
  const id = parseOccurrenceId(ref);
  if (!id) throw new Error("Invalid GBIF occurrence id.");

  const existing = db.findGbifByGbifId(user.id, root, id);
  if (hasLibraryFile(existing)) return { ...existing, duplicate: true };

  const buffer = decodeImage(imageData);
  if (!buffer || !buffer.length) {
    throw new Error("No image data was captured from the page — try again after the image finishes loading.");
  }
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error("Image exceeds the 60 MB limit.");
  // Reject non-images (e.g. an HTML "Request Rejected" page a bot-blocking host
  // returned) BEFORE storing, so a broken item is never created in the library.
  const type = sniffImage(buffer);
  if (!type) {
    throw new Error(`The download for GBIF ${id} was not a valid image — the host likely blocked it.`);
  }

  // Chromium cannot display TIFF, so the library keeps a JPEG of it instead,
  // made the same way as the JPEG copies in pics/.
  let bytes = buffer, ext = type.ext;
  if (ext === ".tif") {
    try {
      bytes = await tiffToJpeg(buffer);
      ext = ".jpg";
    } catch (e) {
      throw new Error(`The TIFF image for GBIF ${id} could not be converted to JPEG (${e.message}). Nothing was saved.`);
    }
  }

  const { occ, meta } = await fetchMeta(id);

  // Another import of this occurrence may have finished while this one waited.
  // From here on nothing awaits, so no other import can interleave.
  const again = db.findGbifByGbifId(user.id, root, id);
  if (hasLibraryFile(again)) return { ...again, duplicate: true };

  // The file is complete on disk before its row exists or names it.
  const gbifDir = path.join(root, GBIF_DIRNAME);
  fs.mkdirSync(gbifDir, { recursive: true });
  const filePath = path.join(gbifDir, `GBIF_${id}${ext}`);
  writeFileAtomic(filePath, bytes);

  if (again) {
    db.transaction(() => {
      db.setGbifFilePath(user.id, again.id, filePath);
      db.setGbifHidden(user.id, [again.id], false);
      db.setGbifUnusable(user.id, [again.id], false); // the new file is judged afresh
    });
    return { ...db.getGbifSource(user.id, again.id), imported: true };
  }

  const row = db.createGbifSource({
    user_id: user.id,
    root_dir: root,
    gbif_id: id,
    file_path: filePath,
    occurrence_url: meta.occurrence_url,
    image_url: meta.image_url,
    citation: meta.citation,
    scientific_name: meta.scientific_name,
    dataset_key: meta.dataset_key,
    dataset_title: meta.dataset_title,
    dataset_doi: meta.dataset_doi,
    publisher: null,
    catalog_number: meta.catalog_number,
    country: meta.country,
    latitude: meta.latitude,
    longitude: meta.longitude,
    raw_json: JSON.stringify(occ),
  });

  return { ...row, imported: true };
}

// The same 16 MP cap and quality as the JPEG copies in pics/.
async function tiffToJpeg(buf) {
  return imageNormalize.encodeJpeg(await imageNormalize.decodeToBgra(buf, ".tif"));
}

// Write to a temporary name in the same folder, then rename, so filePath never
// holds a half-written file. On failure only the temporary file is removed.
function writeFileAtomic(filePath, bytes) {
  const tmp = path.join(path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.part`);
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx" }); // "wx" fails instead of overwriting
    fs.renameSync(tmp, filePath);
  } catch (e) {
    if (e.code !== "EEXIST") { try { fs.unlinkSync(tmp); } catch (_) { /* never created */ } }
    throw e;
  }
}

// Accept a data: URL, a bare base64 string, or a byte array from the renderer.
function decodeImage(imageData) {
  if (!imageData) return null;
  if (Buffer.isBuffer(imageData)) return imageData;
  if (imageData instanceof Uint8Array || Array.isArray(imageData)) return Buffer.from(imageData);
  if (typeof imageData === "string") {
    const b64 = imageData.replace(/^data:[^,]*,/, "");
    return Buffer.from(b64, "base64");
  }
  return null;
}

// Magic-byte sniff — replaces sharp's decode check. Returns the real format as
// { ext, mime }, or null for HTML "blocked" pages and other non-raster payloads,
// which are rejected before anything is written to the library.
function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: ".jpg", mime: "image/jpeg" };
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: ".png", mime: "image/png" };
  // GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return { ext: ".gif", mime: "image/gif" };
  // WEBP: "RIFF"...."WEBP"
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return { ext: ".webp", mime: "image/webp" };
  // TIFF (little- and big-endian)
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)) return { ext: ".tif", mime: "image/tiff" };
  return null;
}

// The library rows of rootDir (without raw_json), each with `species`, the
// species projects it was copied into, `hidden`, true when the user removed it
// from the selection, and `usable`, false when its file cannot go into one
// (also when a species project left it out for its bytes).
function list(user, rootDir) {
  const root = requireRoot(rootDir);
  const species = linkedSpecies(user, root);
  return db.listGbifLibrary(user.id, root).map(({ unusable, ...row }) => ({
    ...row, hidden: !!row.hidden, species: species.get(row.id) || [],
    usable: !unusable && isUsableLibraryFile(row),
  }));
}

// Whether the library file of `row` can go into a species project, judged by
// lstat and name only. Nothing is read, so a cloud-only file (such as a
// Dropbox placeholder) is not downloaded; copyIntoSpecies still checks the
// real format, and a row it leaves out for its bytes is marked in the
// database (gbif_unusable).
function isUsableLibraryFile(row) {
  const file = libraryFile(row);
  if (!file || path.extname(file).toLowerCase() === ".gif") return false;
  try { return fs.lstatSync(file).isFile(); } catch (_) { return false; }
}

// Library row id → names of the species of root that hold its copy. A link
// counts while its species exists and its pics/ folder holds the copy or
// cannot be read, so the images of a species deleted outside the app (or of a
// new species that reuses its name) are free again, but a folder that only
// failed to open (permissions, I/O) never frees its images.
function linkedSpecies(user, root) {
  const picsOf = new Map(); // species name → file names in its pics/, null (gone) or "unknown"
  const out = new Map();
  for (const link of db.listGbifLinks(user.id, root)) {
    if (!picsOf.has(link.species_name)) {
      let names = null;
      try { names = new Set(fs.readdirSync(path.join(root, link.species_name, "pics"))); }
      catch (err) { if (err.code !== "ENOENT" && err.code !== "ENOTDIR") names = "unknown"; } // unreadable: keep the link
      picsOf.set(link.species_name, names);
    }
    const names = picsOf.get(link.species_name);
    if (!names || (names !== "unknown" && !names.has(link.file_name))) continue;
    if (!out.has(link.gbif_source_id)) out.set(link.gbif_source_id, []);
    out.get(link.gbif_source_id).push(link.species_name);
  }
  return out;
}

// At most this many library rows per change to the selection (setHidden); the
// renderer sends larger changes in parts. A species project takes any number.
const MAX_SOURCE_IDS = 5000;

// A non-empty list of at most `max` library row ids, without repeats.
function sourceIdList(ids, max = MAX_SOURCE_IDS) {
  if (!Array.isArray(ids) || !ids.length) throw new Error("No library images were selected.");
  if (ids.length > max) throw new Error(`At most ${max} library images can be used at once.`);
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error("Invalid library image id.");
  return [...new Set(ids)];
}

// Removes library rows from the selection (hidden = true) or puts them back.
// Rows of another user or another folder are left alone.
function setHidden(user, rootDir, sourceIds, hidden) {
  const root = requireRoot(rootDir);
  const ids = sourceIdList(sourceIds);
  if (typeof hidden !== "boolean") throw new Error("Invalid hidden flag.");
  const own = ids.filter(id => {
    const row = db.getGbifSource(user.id, id);
    return row && row.root_dir === root;
  });
  db.setGbifHidden(user.id, own, hidden);
  return { ok: true, changed: own.length };
}

// --- species projects from library rows ------------------------------------

// The library file of `row` as an absolute path, or null unless file_path
// names a file directly in <row's root>/_gbif, the only place saveImport
// writes. Nothing outside that folder is ever read as, or deleted as, a
// library file.
function libraryFile(row) {
  if (!row || typeof row.file_path !== "string" || !path.isAbsolute(row.file_path)) return null;
  if (typeof row.root_dir !== "string" || !row.root_dir) return null;
  const file = path.resolve(row.file_path);
  return path.dirname(file) === path.resolve(row.root_dir, GBIF_DIRNAME) ? file : null;
}

// Whether `row` still has its library file, so importing it again would be a
// duplicate. A file missing from a library folder that is there counts as
// gone, and so does a library folder deleted outside the app from an output
// folder that is there and holds other things (an empty one may be the mount
// point a disconnected share left behind). Any other error, an unavailable
// folder, a dangling link, or a path outside the library folder keeps the
// row a duplicate.
function hasLibraryFile(row) {
  if (!row || !row.file_path) return false;
  const file = libraryFile(row);
  if (!file) return true;
  try { fs.lstatSync(file); return true; }
  catch (e) { if (e.code !== "ENOENT") return true; }
  const dir = path.dirname(file);
  try { return !fs.statSync(dir).isDirectory(); }
  catch (e) { if (e.code !== "ENOENT") return true; }
  try { fs.lstatSync(dir); return true; } // a link whose target is unavailable
  catch (e) { if (e.code !== "ENOENT") return true; }
  try { return !(fs.statSync(row.root_dir).isDirectory() && fs.readdirSync(row.root_dir).some(n => !n.startsWith("."))); }
  catch (_) { return true; }
}

// Library row `id` of root with its file and real format, or { reason } when
// it cannot go into a species project. Reads only the first bytes of the file.
// `unusable` marks a reason that comes from the file's bytes (GIF, not an
// image), which no retry changes; such rows are always the caller's own.
function inspectSource(user, root, id) {
  const row = db.getGbifSource(user.id, id);
  if (!row || row.root_dir !== root) return { reason: "This image is not in the library of this output folder." };
  if (!/^\d+$/.test(String(row.gbif_id))) return { reason: "This library entry has no valid GBIF id." };
  if (!row.file_path) return { reason: "A library image was removed from the library folder." };
  const src = libraryFile(row);
  if (!src) return { reason: `A library image is not in the library folder (${GBIF_DIRNAME}).` };
  let head = Buffer.alloc(16);
  try {
    if (!fs.lstatSync(src).isFile()) return { reason: "A library file is not a regular file." };
    const fd = fs.openSync(src, "r");
    try { head = head.subarray(0, fs.readSync(fd, head, 0, head.length, 0)); } finally { fs.closeSync(fd); }
  } catch (e) {
    return { reason: e.code === "ENOENT" ? "An image file is missing from the library folder." : `An image file could not be read (${e.code || e.message}).` };
  }
  const type = sniffImage(head);
  if (!type) return { reason: "A library file is not an image.", unusable: true };
  if (type.ext === ".gif") return { reason: "GIF images cannot be transcribed.", unusable: true };
  return { row, src, type };
}

// An entry of `missing`: { sourceId, reason }, plus unusable: true when the
// reason comes from the file's bytes.
function missingEntry(id, { reason, unusable }) {
  return { sourceId: id, reason, ...(unusable ? { unusable: true } : {}) };
}

// Which library rows of rootDir can go into a species project, and why the
// others cannot. Checks the arguments; reads only the first bytes of files.
function checkCopyable(user, rootDir, sourceIds) {
  const root = requireRoot(rootDir);
  const copyable = [], missing = [];
  for (const id of sourceIdList(sourceIds, Infinity)) {
    const s = inspectSource(user, root, id);
    if (s.reason) missing.push(missingEntry(id, s));
    else copyable.push(id);
  }
  return { root, copyable, missing };
}

/*
 * Copy the images of library rows `sourceIds` into a species' pics/ folder as
 * GBIF_<gbif_id>.<ext>, the extension of their real format. A TIFF becomes a
 * JPEG, as in saveImport. Only rows of this user and of rootDir are used, and
 * only files inside its library folder are read. Files are copied, never
 * linked or moved, and nothing in picsDir is overwritten. Rows that cannot be
 * used (gone, unreadable, GIF, name taken) are listed in `missing`. Writes
 * nothing outside picsDir.
 */
async function copyIntoSpecies(user, rootDir, sourceIds, picsDir) {
  const root = requireRoot(rootDir);
  const copied = [], missing = [];
  for (const id of sourceIdList(sourceIds, Infinity)) {
    const s = inspectSource(user, root, id);
    if (s.reason) { missing.push(missingEntry(id, s)); continue; }
    const isTiff = s.type.ext === ".tif";
    const fileName = `GBIF_${s.row.gbif_id}${isTiff ? ".jpg" : s.type.ext}`;
    const dest = path.join(picsDir, fileName);
    let jpeg = null;
    if (isTiff) {
      try { jpeg = await tiffToJpeg(fs.readFileSync(s.src)); }
      catch (e) { missing.push({ sourceId: id, reason: `A TIFF image could not be converted to JPEG (${e.message}).` }); continue; }
    }
    try {
      if (jpeg) fs.writeFileSync(dest, jpeg, { flag: "wx" });
      else fs.copyFileSync(s.src, dest, fs.constants.COPYFILE_EXCL);
    } catch (e) {
      if (e.code === "EEXIST") { missing.push({ sourceId: id, reason: `A file named ${fileName} is already in the project.` }); continue; }
      // Not EEXIST, so dest was not there before: remove what this call wrote.
      try { fs.unlinkSync(dest); } catch (_) { /* never created */ }
      throw e;
    }
    copied.push({ sourceId: id, fileName });
  }
  return { copied, missing };
}

// Writes <speciesDir>/vv_run/gbif_sources.json: where each copied image came
// from, keyed by its file stem, in the shape the earlier GBIF project builds
// wrote. It travels with the species folder. Never overwrites an existing file.
function writeSpeciesSources(user, speciesDir, copied) {
  const sources = {};
  for (const { sourceId, fileName } of copied) {
    const row = db.getGbifSource(user.id, sourceId);
    if (!row) continue;
    sources[path.basename(fileName, path.extname(fileName))] = {
      gbif_id: row.gbif_id, occurrence_url: row.occurrence_url, image_url: row.image_url,
      scientific_name: row.scientific_name, catalog_number: row.catalog_number,
      country: row.country, citation: row.citation,
    };
  }
  const dir = path.join(speciesDir, "vv_run");
  const file = path.join(dir, "gbif_sources.json");
  fs.mkdirSync(dir, { recursive: true });
  try { fs.writeFileSync(file, JSON.stringify(sources, null, 2), { encoding: "utf-8", flag: "wx" }); }
  catch (e) {
    // Not EEXIST, so the file was not there before: remove a partial one.
    if (e.code !== "EEXIST") { try { fs.unlinkSync(file); } catch (_) { /* never created */ } }
    throw e;
  }
}

// --- bulk enumeration (download all images in a search) --------------------

const ENUM_MAX = 500;    // hard cap — the gallery can match millions, and large
                         // summaries degrade; 500 is the max per import.
const ENUM_PAGE = 300;   // GBIF's max page size

// gbif.org's CURRENT default taxonomy is Catalogue of Life XR, whose taxon keys
// are alphanumeric (e.g. taxonKey=4J2JZ = Pinus torreyana) — NOT the classic
// integer GBIF-backbone keys. The occurrence API only resolves those keys when
// told which checklist to use (`checklistKey`); without it the default backbone
// is queried and an alphanumeric key silently matches nothing (count 0).
const COL_XR_CHECKLIST = "7ddf754f-d193-4cc9-b351-99906754a03b";
const TAXON_KEY_PARAMS = new Set([
  "taxonKey", "taxonKeys", "acceptedTaxonKey", "speciesKey", "genusKey",
  "familyKey", "orderKey", "classKey", "phylumKey", "kingdomKey", "subgenusKey",
]);

// Translate a gbif.org gallery/search URL into an api.gbif.org occurrence
// search URL: forward the filter params verbatim, drop UI-only ones, add the
// CoL-XR checklistKey when the taxon filter is one of its alphanumeric keys,
// force StillImage so only imaged records come back, and page.
function buildSearchApiUrl(searchUrl, { limit, offset }) {
  const web = new URL(searchUrl);
  const api = new URL(`${GBIF_API}/occurrence/search`);
  const DROP = new Set(["view", "entity", "offset", "limit", "dwca_extension"]);
  let alphanumericTaxon = false;
  let hasChecklist = false;
  for (const [k, v] of web.searchParams) {
    if (DROP.has(k) || k.startsWith("_")) continue; // '_CfChlFTk' (Cloudflare) etc.
    if (k === "checklistKey") hasChecklist = true;
    if (TAXON_KEY_PARAMS.has(k) && /[a-z]/i.test(v)) alphanumericTaxon = true;
    api.searchParams.append(k, v);
  }
  // Non-numeric taxon key ⇒ it's a CoL-XR key; tell the API to use that taxonomy.
  if (alphanumericTaxon && !hasChecklist) api.searchParams.set("checklistKey", COL_XR_CHECKLIST);
  api.searchParams.set("mediaType", "StillImage"); // only records that have an image
  api.searchParams.set("limit", String(limit));
  api.searchParams.set("offset", String(offset));
  return api.toString();
}

/*
 * Enumerate every imaged occurrence matching the current GBIF search, by
 * paginating the open JSON API (NOT by scraping the gallery). Returns the id +
 * image URL for each, flagged with whether it's already imported, plus the true
 * total and whether we hit the ENUM_MAX cap. The renderer then downloads each
 * image through the browser session and calls saveImport().
 */
async function enumerateSearch(user, rootDir, searchUrl, opts = {}) {
  const root = requireRoot(rootDir);
  if (!/^https?:\/\//i.test(String(searchUrl || ""))) {
    throw new Error("Open a GBIF search (gallery) first.");
  }
  const max = Math.min(opts.max || ENUM_MAX, ENUM_MAX); // never exceed the hard cap
  const out = [];
  let offset = 0, total = 0, endOfRecords = false;
  while (out.length < max && !endOfRecords && offset <= 100000) {
    const page = await fetchJson(buildSearchApiUrl(searchUrl, { limit: ENUM_PAGE, offset }));
    total = page.count || 0;
    for (const occ of (page.results || [])) {
      const img = pickImageUrl(occ);
      if (!img) continue;
      out.push({ gbif_id: String(occ.key), image_url: img, scientific_name: occ.scientificName || null });
      if (out.length >= max) break;
    }
    // An empty page also ends the search, in case endOfRecords is never set.
    endOfRecords = !!page.endOfRecords || !(page.results || []).length;
    offset += ENUM_PAGE;
  }
  // A row kept only as a citation, or whose library file is gone, can be imported again.
  const existing = new Set(db.listGbifSources(user.id, root).filter(hasLibraryFile).map(r => String(r.gbif_id)));
  for (const o of out) o.already_imported = existing.has(o.gbif_id);
  return { total, occurrences: out, capped: total > out.length };
}

// --- saved GBIF searches (bookmarks) ---------------------------------------

// Build a short human label from a gbif.org search URL (query, then a couple of
// notable filters) so the bookmarks dropdown is readable.
function deriveBookmarkLabel(url) {
  try {
    const u = new URL(url);
    const p = u.searchParams;
    const q = p.get("q");
    if (q) return `“${q}”`;
    const parts = [];
    const taxon = p.get("taxon_key") || p.get("taxonKey");
    if (taxon) parts.push(`taxon ${taxon}`);
    if (p.get("country")) parts.push(p.get("country"));
    const bor = p.get("basisOfRecord") || p.get("basis_of_record");
    if (bor) parts.push(String(bor).toLowerCase().replace(/_/g, " "));
    if (parts.length) return `GBIF: ${parts.join(", ")}`;
    return `${u.hostname}${u.pathname}`;
  } catch (_) { return String(url); }
}

function bookmarkSearch(user, rootDir, url, label) {
  const root = requireRoot(rootDir);
  const u = String(url || "").trim();
  if (!/^https?:\/\//i.test(u)) throw new Error("Nothing to bookmark yet — browse GBIF first.");
  const existing = db.findGbifBookmarkByUrl(user.id, root, u);
  if (existing) return { ...existing, duplicate: true };
  const finalLabel = (label && String(label).trim()) || deriveBookmarkLabel(u);
  return db.createGbifBookmark({ user_id: user.id, root_dir: root, url: u, label: finalLabel });
}

function listBookmarks(user, rootDir) {
  const root = requireRoot(rootDir);
  return db.listGbifBookmarks(user.id, root);
}

function removeBookmark(user, id) {
  const row = db.findGbifBookmarkById(user.id, id);
  if (!row) throw new Error("Bookmark not found.");
  db.removeGbifBookmark(user.id, id);
  return { ok: true };
}

// Remove a GBIF reference row and its stored image file. The file is deleted
// only when it is in the row's library folder and no other library row (also
// of another account using the same output folder) still names it. A row whose
// image is in a species project keeps its citation for References and the
// exports: only its library file goes, and { ok, kept, species } is returned,
// with fileKept set when its file stayed on disk: "shared" when another
// library row names it, "outside" when it is not in the library folder.
// Any row whose library file could not be deleted (locked, read-only) gets
// fileKept "in-use", with `file` and the error `code`; no row names it then.
function remove(user, id) {
  const row = db.getGbifSource(user.id, id);
  if (!row) throw new Error("GBIF reference not found.");
  // An offline output folder (unmounted drive, dropped share) makes every
  // species pics/ folder read as gone, so nothing could tell that a species
  // still uses this image. Change nothing until the folder is back.
  const unavailable = () => new Error(`The output folder ${row.root_dir} is not available. Reconnect it, then remove the reference.`);
  let rootOk = false;
  try { rootOk = fs.statSync(row.root_dir).isDirectory(); } catch (_) { /* unavailable */ }
  if (!rootOk) throw unavailable();
  const species = linkedSpecies(user, row.root_dir).get(row.id) || [];
  // A disconnected share can leave its mount point behind as an empty folder,
  // which passes the check above. When the database still links this row to a
  // species whose copy the folder no longer shows, the output folder must hold
  // something other than dot-files, as in hasLibraryFile(). A species or
  // library folder deleted outside the app then still frees the row.
  if (!species.length && db.listGbifLinks(user.id, row.root_dir).some(l => l.gbif_source_id === row.id)) {
    let filled = false;
    try { filled = fs.readdirSync(row.root_dir).some(n => !n.startsWith(".")); } catch (_) { /* unavailable */ }
    if (!filled) throw unavailable();
  }
  const file = libraryFile(row);
  const shared = file && (db.countOtherGbifFileUses(row.id, row.file_path) > 0 ||
    (file !== row.file_path && db.countOtherGbifFileUses(row.id, file) > 0));
  const fileKept = !row.file_path ? null : !file ? "outside" : shared ? "shared" : null;
  if (species.length) {
    db.clearGbifFilePath(user.id, id);
  } else {
    db.transaction(() => {
      db.removeGbifSource(user.id, id);
      db.unlinkGbifSource(user.id, id);
      db.setGbifHidden(user.id, [id], false);
      db.setGbifUnusable(user.id, [id], false);
    });
  }
  // After the database change, so a failed one never costs the file.
  let failed = null;
  if (file && !shared) {
    try { fs.unlinkSync(file); }
    catch (e) { if (e.code !== "ENOENT") failed = e.code || "error"; } // ENOENT: already gone
  }
  if (failed) {
    const extra = { fileKept: "in-use", file, code: failed };
    return species.length ? { ok: true, kept: true, species, ...extra } : { ok: true, ...extra };
  }
  return species.length
    ? { ok: true, kept: true, species, ...(fileKept ? { fileKept } : {}) }
    : { ok: true };
}

module.exports = {
  getOccurrence, saveImport, list, remove, parseOccurrenceId, enumerateSearch,
  bookmarkSearch, listBookmarks, removeBookmark,
  setHidden, checkCopyable, copyIntoSpecies, writeSpeciesSources,
  _buildSearchApiUrl: buildSearchApiUrl, // test seam
  _sniffImage: sniffImage,               // test seam
};
