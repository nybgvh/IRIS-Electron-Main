/**
 * database.js — SQLite via sql.js (pure JS, no native compilation needed)
 */

const path    = require("path");
const fs      = require("fs");

let db     = null;
let dbPath = null;
let txDepth = 0; // open transaction() calls; see transaction()

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at    TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS firebase_profiles (
    project_id   TEXT NOT NULL,
    firebase_uid TEXT NOT NULL,
    user_id      INTEGER NOT NULL UNIQUE REFERENCES users(id),
    PRIMARY KEY (project_id, firebase_uid)
  );

  CREATE TABLE IF NOT EXISTS species (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name             TEXT NOT NULL,
    display_name     TEXT NOT NULL,
    root_dir         TEXT NOT NULL,
    specimen_count   INTEGER DEFAULT 0,
    has_summary      INTEGER DEFAULT 0,
    generated_at     TEXT,
    model            TEXT,
    language         TEXT,
    sec_taxonomy         TEXT,
    sec_geographic_range TEXT,
    sec_habitat          TEXT,
    sec_ecology          TEXT,
    sec_use_and_trade    TEXT,
    sec_threats          TEXT,
    created_at       TEXT DEFAULT (datetime('now')),
    updated_at       TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, name, root_dir)
  );

  CREATE TABLE IF NOT EXISTS specimens (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    species_id           INTEGER NOT NULL REFERENCES species(id) ON DELETE CASCADE,
    source_image         TEXT NOT NULL,
    filename             TEXT,
    scientific_name      TEXT,
    country              TEXT,
    state_province       TEXT,
    locality             TEXT,
    habitat              TEXT,
    specimen_description TEXT,
    min_elevation        REAL,
    max_elevation        REAL,
    collection_date      TEXT,
    decimal_latitude     REAL,
    decimal_longitude    REAL,
    gps_confidence       TEXT,
    additional_text      TEXT,
    ocr_text             TEXT
  );

  CREATE TABLE IF NOT EXISTS pics (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    species_id INTEGER NOT NULL REFERENCES species(id) ON DELETE CASCADE,
    stem       TEXT NOT NULL,
    file_path  TEXT NOT NULL,
    UNIQUE(species_id, stem)
  );

  CREATE INDEX IF NOT EXISTS idx_species_user     ON species(user_id);
  CREATE INDEX IF NOT EXISTS idx_specimens_species ON specimens(species_id);
  CREATE INDEX IF NOT EXISTS idx_pics_species      ON pics(species_id);

  -- GBIF library: occurrences imported from the GBIF browser tab, scoped to the
  -- user's current output-root folder (the "library"). One row per occurrence,
  -- linked to a locally stored image at file_path.
  CREATE TABLE IF NOT EXISTS gbif_sources (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    root_dir        TEXT NOT NULL,
    gbif_id         TEXT NOT NULL,
    file_path       TEXT,
    occurrence_url  TEXT,
    image_url       TEXT,
    citation        TEXT,
    scientific_name TEXT,
    dataset_key     TEXT,
    dataset_title   TEXT,
    dataset_doi     TEXT,
    publisher       TEXT,
    catalog_number  TEXT,
    country         TEXT,
    latitude        REAL,
    longitude       REAL,
    raw_json        TEXT,
    created_at      TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS gbif_bookmarks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    root_dir   TEXT NOT NULL,
    url        TEXT NOT NULL,
    label      TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_gbif_user_root_id     ON gbif_sources(user_id, root_dir, gbif_id);
  CREATE INDEX        IF NOT EXISTS idx_gbif_user_root        ON gbif_sources(user_id, root_dir);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_gbif_bm_user_root_url ON gbif_bookmarks(user_id, root_dir, url);

  -- Library rows copied into a species project: one row per library image and
  -- species, with the file name of its copy in <species>/pics/.
  CREATE TABLE IF NOT EXISTS gbif_species_links (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id        INTEGER NOT NULL,
    root_dir       TEXT NOT NULL,
    gbif_source_id INTEGER NOT NULL,
    species_name   TEXT NOT NULL,
    file_name      TEXT NOT NULL,
    created_at     TEXT DEFAULT (datetime('now')),
    UNIQUE(gbif_source_id, species_name)
  );
  CREATE INDEX IF NOT EXISTS idx_gbif_links_sp ON gbif_species_links(user_id, root_dir, species_name);

  -- Library rows the user removed from the GBIF selection (the rows and their
  -- files stay in the library).
  CREATE TABLE IF NOT EXISTS gbif_tray_hidden (
    user_id        INTEGER NOT NULL,
    gbif_source_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, gbif_source_id)
  );

  -- Library rows a species project left out for their bytes (a GIF, or a file
  -- that is not an image, saved under an image name by older versions). They
  -- cannot go into the selection until the image is downloaded again.
  CREATE TABLE IF NOT EXISTS gbif_unusable (
    user_id        INTEGER NOT NULL,
    gbif_source_id INTEGER NOT NULL,
    PRIMARY KEY (user_id, gbif_source_id)
  );

  -- Per species: how its images are transcribed ("gemini" for herbarium
  -- labels, "ocr" for printed text read by Tesseract on this computer).
  CREATE TABLE IF NOT EXISTS species_options (
    user_id         INTEGER NOT NULL,
    root_dir        TEXT NOT NULL,
    species_name    TEXT NOT NULL,
    transcribe_mode TEXT NOT NULL DEFAULT 'gemini',
    PRIMARY KEY (user_id, root_dir, species_name)
  );
`;

// ── Persist ───────────────────────────────────────────────────────────────────
// Does nothing while a transaction() is open: it saves once after COMMIT, and
// db.export() closes and reopens the database, which would silently roll back
// the open transaction.
function persist() {
  if (!db || !dbPath || txDepth > 0) return;
  try { fs.writeFileSync(dbPath, Buffer.from(db.export())); }
  catch (err) { console.error("[DB] persist failed:", err.message); }
}

// ── Init ──────────────────────────────────────────────────────────────────────
async function init(userDataPath) {
  if (db) return db;
  let initSqlJs;
  try { initSqlJs = require("sql.js"); }
  catch (err) { console.error("[DB] sql.js not available:", err.message); return null; }

  const SQL = await initSqlJs();
  dbPath = path.join(userDataPath, "redlist.db");
  console.log("[DB] Opening:", dbPath);

  db = fs.existsSync(dbPath)
    ? new SQL.Database(fs.readFileSync(dbPath))
    : new SQL.Database();

  db.run(SCHEMA);
  persist();
  return db;
}

// ── Query helpers ─────────────────────────────────────────────────────────────
function run(sql, p = []) { db.run(sql, p); persist(); }

function get(sql, p = []) {
  const s = db.prepare(sql);
  s.bind(p);
  const row = s.step() ? s.getAsObject() : null;
  s.free();
  return row;
}

function all(sql, p = []) {
  const s = db.prepare(sql), rows = [];
  s.bind(p);
  while (s.step()) rows.push(s.getAsObject());
  s.free();
  return rows;
}

// Runs fn() in one transaction and saves the file once, after COMMIT. If fn
// throws, everything it wrote is rolled back, nothing is saved and the error
// is rethrown. fn must be synchronous: an await inside it would let other IPC
// handlers write into the open transaction. A nested call joins the outer
// transaction through a savepoint, so its own failure undoes only its own
// writes, and nothing is saved until the outermost call commits.
function transaction(fn) {
  const outer = txDepth === 0;
  const savepoint = `iris_tx_${txDepth}`;
  db.run(outer ? "BEGIN TRANSACTION" : `SAVEPOINT ${savepoint}`);
  txDepth++;
  let result;
  try {
    result = fn();
    if (result && typeof result.then === "function") {
      throw new Error("db.transaction(fn) needs a synchronous fn, but fn returned a promise; its writes were rolled back");
    }
    db.run(outer ? "COMMIT" : `RELEASE ${savepoint}`);
  } catch (err) {
    try {
      if (outer) db.run("ROLLBACK");
      else { db.run(`ROLLBACK TO ${savepoint}`); db.run(`RELEASE ${savepoint}`); }
    } catch (_) { /* SQLite already ended it; keep the original error */ }
    throw err;
  } finally {
    txDepth--;
  }
  if (outer) persist();
  return result;
}

// ── Users ─────────────────────────────────────────────────────────────────────
function getFirebaseProfile(projectId, firebaseUser) {
  const existing = get("SELECT user_id FROM firebase_profiles WHERE project_id=? AND firebase_uid=?", [projectId, firebaseUser.uid]);
  if (existing) return getUser(existing.user_id);

  // Keep numeric IDs so existing species and GBIF queries stay unchanged.
  db.run("BEGIN TRANSACTION");
  try {
    db.run("INSERT INTO users (username, password_hash) VALUES (?,?)", [
      `firebase:${projectId}:${firebaseUser.uid}`, "!firebase-managed",
    ]);
    const id = get("SELECT last_insert_rowid() AS id").id;
    db.run("INSERT INTO firebase_profiles (project_id, firebase_uid, user_id) VALUES (?,?,?)", [projectId, firebaseUser.uid, id]);
    db.run("COMMIT");
    persist();
    return getUser(id);
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
}

function getUser(id) {
  return get("SELECT id, username, created_at FROM users WHERE id=?", [id]);
}

// ── Species (scoped to user) ──────────────────────────────────────────────────
function upsertSpecies({ userId, name, displayName, rootDir, specimenCount, hasSummary }) {
  run(`
    INSERT INTO species (user_id, name, display_name, root_dir, specimen_count, has_summary, updated_at)
    VALUES (?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(user_id, name, root_dir) DO UPDATE SET
      display_name=excluded.display_name,
      specimen_count=excluded.specimen_count,
      has_summary=excluded.has_summary,
      updated_at=datetime('now')
  `, [userId, name, displayName, rootDir, specimenCount, hasSummary ? 1 : 0]);
  return get("SELECT * FROM species WHERE user_id=? AND name=? AND root_dir=?", [userId, name, rootDir]);
}

function getAllSpecies(userId, rootDir) {
  return all("SELECT * FROM species WHERE user_id=? AND root_dir=? ORDER BY name", [userId, rootDir]);
}

function getSpeciesByName(userId, name, rootDir) {
  return get("SELECT * FROM species WHERE user_id=? AND name=? AND root_dir=?", [userId, name, rootDir]);
}

function updateSummary(userId, speciesName, rootDir, summaryData) {
  // Accept either a structured JSON object or raw string (legacy)
  if (typeof summaryData === 'string') {
    // Legacy plain text — store in taxonomy section as fallback
    run(`
      UPDATE species SET has_summary=1, sec_taxonomy=?, updated_at=datetime('now')
      WHERE user_id=? AND name=? AND root_dir=?
    `, [summaryData, userId, speciesName, rootDir]);
    return;
  }
  const s = summaryData.sections || {};
  run(`
    UPDATE species SET
      has_summary=1, generated_at=?, model=?, language=?,
      sec_taxonomy=?, sec_geographic_range=?, sec_habitat=?,
      sec_ecology=?, sec_use_and_trade=?, sec_threats=?,
      updated_at=datetime('now')
    WHERE user_id=? AND name=? AND root_dir=?
  `, [
    summaryData.generated_at || null,
    summaryData.model        || null,
    summaryData.language     || null,
    s.taxonomy               || null,
    s.geographic_range       || null,
    s.habitat                || null,
    s.ecology                || null,
    s.use_and_trade          || null,
    s.threats                || null,
    userId, speciesName, rootDir,
  ]);
}

function getSummary(userId, speciesName, rootDir) {
  const row = get("SELECT * FROM species WHERE user_id=? AND name=? AND root_dir=?",
    [userId, speciesName, rootDir]);
  if (!row || !row.has_summary) return null;
  return {
    generated_at: row.generated_at,
    model:        row.model,
    language:     row.language,
    species:      speciesName,
    sections: {
      taxonomy:         row.sec_taxonomy         || "",
      geographic_range: row.sec_geographic_range || "",
      habitat:          row.sec_habitat          || "",
      ecology:          row.sec_ecology          || "",
      use_and_trade:    row.sec_use_and_trade    || "",
      threats:          row.sec_threats          || "",
    },
  };
}

// ── Specimens ─────────────────────────────────────────────────────────────────
function upsertSpecimens(speciesId, specimens) {
  transaction(() => {
    run("DELETE FROM specimens WHERE species_id=?", [speciesId]);
    for (const s of specimens) {
      run(`INSERT INTO specimens (
        species_id,source_image,filename,scientific_name,country,state_province,
        locality,habitat,specimen_description,min_elevation,max_elevation,
        collection_date,decimal_latitude,decimal_longitude,gps_confidence,
        additional_text,ocr_text
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        speciesId, s.source_image, s.filename, s.scientific_name, s.country,
        s.state_province, s.locality, s.habitat, s.specimen_description,
        s.min_elevation, s.max_elevation, s.collection_date,
        s.decimal_latitude, s.decimal_longitude, s.gps_confidence,
        s.additional_text, s.ocr_text,
      ]);
    }
  });
}

function getSpecimens(speciesId) {
  return all("SELECT * FROM specimens WHERE species_id=?", [speciesId]);
}

// ── Pics ──────────────────────────────────────────────────────────────────────
function upsertPics(speciesId, picsMap) {
  transaction(() => {
    run("DELETE FROM pics WHERE species_id=?", [speciesId]);
    for (const [stem, filePath] of Object.entries(picsMap)) {
      run("INSERT OR REPLACE INTO pics (species_id,stem,file_path) VALUES (?,?,?)",
        [speciesId, stem, filePath]);
    }
  });
}

function getPicsMap(speciesId) {
  return Object.fromEntries(
    all("SELECT stem,file_path FROM pics WHERE species_id=?", [speciesId])
      .map(r => [r.stem, r.file_path])
  );
}

function getLastFolder(userId) {
  // Returns the most recently updated root_dir for this user
  const row = get(`
    SELECT root_dir FROM species
    WHERE user_id=?
    ORDER BY updated_at DESC LIMIT 1
  `, [userId]);
  return row ? row.root_dir : null;
}

function getUserFolders(userId) {
  // All distinct folders this user has opened, most recent first
  return all(`
    SELECT DISTINCT root_dir, MAX(updated_at) as last_used
    FROM species WHERE user_id=?
    GROUP BY root_dir
    ORDER BY last_used DESC
  `, [userId]);
}

function deleteSpecies(userId, name, rootDir) {
  run("DELETE FROM species WHERE user_id=? AND name=? AND root_dir=?", [userId, name, rootDir]);
}

// Deletes a species with its specimens and pics rows, in one transaction.
// Foreign keys are not enforced, so ON DELETE CASCADE never removes them.
function deleteSpeciesRows(userId, name, rootDir) {
  const row = getSpeciesByName(userId, name, rootDir);
  if (!row) return;
  transaction(() => {
    run("DELETE FROM specimens WHERE species_id=?", [row.id]);
    run("DELETE FROM pics WHERE species_id=?", [row.id]);
    run("DELETE FROM species WHERE id=?", [row.id]);
  });
}

// ── Species options (scoped to user) ──────────────────────────────────────────
// The stored transcription mode of a species, or null when none is stored.
function getSpeciesMode(userId, rootDir, name) {
  const row = get("SELECT transcribe_mode FROM species_options WHERE user_id=? AND root_dir=? AND species_name=?",
    [userId, rootDir, name]);
  return row ? row.transcribe_mode : null;
}

// Stores the transcription mode of a species. Does nothing unless the species
// belongs to this user and folder.
function setSpeciesMode(userId, rootDir, name, mode) {
  run(`
    INSERT INTO species_options (user_id, root_dir, species_name, transcribe_mode)
    SELECT user_id, root_dir, name, ? FROM species WHERE user_id=? AND root_dir=? AND name=?
    ON CONFLICT(user_id, root_dir, species_name) DO UPDATE SET transcribe_mode=excluded.transcribe_mode
  `, [mode, userId, rootDir, name]);
}

function deleteSpeciesOptions(userId, rootDir, name) {
  run("DELETE FROM species_options WHERE user_id=? AND root_dir=? AND species_name=?", [userId, rootDir, name]);
}

// ── GBIF library ──────────────────────────────────────────────────────────────
function createGbifSource(rec) {
  run(`INSERT INTO gbif_sources (
    user_id, root_dir, gbif_id, file_path, occurrence_url, image_url, citation,
    scientific_name, dataset_key, dataset_title, dataset_doi, publisher,
    catalog_number, country, latitude, longitude, raw_json
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
    rec.user_id, rec.root_dir, String(rec.gbif_id),
    rec.file_path ?? null, rec.occurrence_url ?? null, rec.image_url ?? null,
    rec.citation ?? null, rec.scientific_name ?? null, rec.dataset_key ?? null,
    rec.dataset_title ?? null, rec.dataset_doi ?? null, rec.publisher ?? null,
    rec.catalog_number ?? null, rec.country ?? null,
    rec.latitude ?? null, rec.longitude ?? null, rec.raw_json ?? null,
  ]);
  return findGbifByGbifId(rec.user_id, rec.root_dir, rec.gbif_id);
}

function findGbifByGbifId(userId, rootDir, gbifId) {
  return get(
    "SELECT * FROM gbif_sources WHERE user_id=? AND root_dir=? AND gbif_id=?",
    [userId, rootDir, String(gbifId)]
  );
}

function listGbifSources(userId, rootDir) {
  return all(
    "SELECT * FROM gbif_sources WHERE user_id=? AND root_dir=? ORDER BY created_at DESC, id DESC",
    [userId, rootDir]
  );
}

function getGbifSource(userId, id) {
  return get("SELECT * FROM gbif_sources WHERE user_id=? AND id=?", [userId, id]);
}

function removeGbifSource(userId, id) {
  run("DELETE FROM gbif_sources WHERE user_id=? AND id=?", [userId, id]);
}

// The library rows of a folder without raw_json (the full API record, the
// bulk of each row), each with hidden = 1 when the user removed it from the
// selection and unusable = 1 when a species project left it out for its bytes.
function listGbifLibrary(userId, rootDir) {
  return all(`
    SELECT g.id, g.user_id, g.root_dir, g.gbif_id, g.file_path, g.occurrence_url, g.image_url,
           g.citation, g.scientific_name, g.dataset_key, g.dataset_title, g.dataset_doi,
           g.publisher, g.catalog_number, g.country, g.latitude, g.longitude, g.created_at,
           EXISTS (SELECT 1 FROM gbif_tray_hidden h
                   WHERE h.user_id = g.user_id AND h.gbif_source_id = g.id) AS hidden,
           EXISTS (SELECT 1 FROM gbif_unusable u
                   WHERE u.user_id = g.user_id AND u.gbif_source_id = g.id) AS unusable
    FROM gbif_sources g
    WHERE g.user_id=? AND g.root_dir=?
    ORDER BY g.created_at DESC, g.id DESC
  `, [userId, rootDir]);
}

// Keeps the row (its citation) but forgets its library file.
function clearGbifFilePath(userId, id) {
  run("UPDATE gbif_sources SET file_path=NULL WHERE user_id=? AND id=?", [userId, id]);
}

// Gives a row kept only as a citation its library file again.
function setGbifFilePath(userId, id, filePath) {
  run("UPDATE gbif_sources SET file_path=? WHERE user_id=? AND id=?", [filePath, userId, id]);
}

// How many library rows other than `id`, of any user, name the file at
// filePath (two accounts can share an output folder). Letter case is ignored,
// so a doubtful match keeps the file rather than deleting it.
function countOtherGbifFileUses(id, filePath) {
  return get("SELECT COUNT(*) AS n FROM gbif_sources WHERE id<>? AND file_path=? COLLATE NOCASE",
    [id, filePath]).n;
}

// ── GBIF library rows in species projects ─────────────────────────────────────
// Records that library row sourceId was copied into species speciesName as
// pics/fileName. Does nothing unless the row belongs to this user and folder.
function linkGbifToSpecies(userId, rootDir, sourceId, speciesName, fileName) {
  run(`
    INSERT INTO gbif_species_links (user_id, root_dir, gbif_source_id, species_name, file_name)
    SELECT user_id, root_dir, id, ?, ? FROM gbif_sources WHERE user_id=? AND root_dir=? AND id=?
    ON CONFLICT(gbif_source_id, species_name) DO UPDATE SET
      file_name=excluded.file_name, created_at=datetime('now')
  `, [speciesName, fileName, userId, rootDir, sourceId]);
}

// The links of a folder whose species still exists for this user; links of a
// deleted species are left out.
function listGbifLinks(userId, rootDir) {
  return all(`
    SELECT l.gbif_source_id, l.species_name, l.file_name
    FROM gbif_species_links l
    JOIN species s ON s.user_id = l.user_id AND s.root_dir = l.root_dir AND s.name = l.species_name
    WHERE l.user_id=? AND l.root_dir=?
    ORDER BY l.species_name, l.gbif_source_id
  `, [userId, rootDir]);
}

function unlinkGbifSpecies(userId, rootDir, name) {
  run("DELETE FROM gbif_species_links WHERE user_id=? AND root_dir=? AND species_name=?", [userId, rootDir, name]);
}

function unlinkGbifSource(userId, sourceId) {
  run("DELETE FROM gbif_species_links WHERE user_id=? AND gbif_source_id=?", [userId, sourceId]);
}

// Removes library rows from the selection (hidden = true) or puts them back,
// in one transaction. Only this user's rows can be hidden.
function setGbifHidden(userId, sourceIds, hidden) {
  transaction(() => {
    for (const id of sourceIds) {
      if (hidden) {
        run(`INSERT OR IGNORE INTO gbif_tray_hidden (user_id, gbif_source_id)
             SELECT user_id, id FROM gbif_sources WHERE user_id=? AND id=?`, [userId, id]);
      } else {
        run("DELETE FROM gbif_tray_hidden WHERE user_id=? AND gbif_source_id=?", [userId, id]);
      }
    }
  });
}

// Marks library rows a species project left out for their bytes, or clears
// the mark, in one transaction. Only this user's rows can be marked.
function setGbifUnusable(userId, sourceIds, unusable) {
  transaction(() => {
    for (const id of sourceIds) {
      if (unusable) {
        run(`INSERT OR IGNORE INTO gbif_unusable (user_id, gbif_source_id)
             SELECT user_id, id FROM gbif_sources WHERE user_id=? AND id=?`, [userId, id]);
      } else {
        run("DELETE FROM gbif_unusable WHERE user_id=? AND gbif_source_id=?", [userId, id]);
      }
    }
  });
}

function createGbifBookmark(rec) {
  run("INSERT INTO gbif_bookmarks (user_id, root_dir, url, label) VALUES (?,?,?,?)",
    [rec.user_id, rec.root_dir, rec.url, rec.label ?? null]);
  return findGbifBookmarkByUrl(rec.user_id, rec.root_dir, rec.url);
}

function findGbifBookmarkByUrl(userId, rootDir, url) {
  return get(
    "SELECT * FROM gbif_bookmarks WHERE user_id=? AND root_dir=? AND url=?",
    [userId, rootDir, url]
  );
}

function findGbifBookmarkById(userId, id) {
  return get("SELECT * FROM gbif_bookmarks WHERE user_id=? AND id=?", [userId, id]);
}

function listGbifBookmarks(userId, rootDir) {
  return all(
    "SELECT * FROM gbif_bookmarks WHERE user_id=? AND root_dir=? ORDER BY created_at DESC, id DESC",
    [userId, rootDir]
  );
}

function removeGbifBookmark(userId, id) {
  run("DELETE FROM gbif_bookmarks WHERE user_id=? AND id=?", [userId, id]);
}

module.exports = {
  init,
  getFirebaseProfile, getUser,
  getLastFolder, getUserFolders,
  upsertSpecies, getAllSpecies, getSpeciesByName, updateSummary, getSummary,
  upsertSpecimens, getSpecimens,
  upsertPics, getPicsMap,
  deleteSpecies, deleteSpeciesRows,
  getSpeciesMode, setSpeciesMode, deleteSpeciesOptions,
  transaction,
  createGbifSource, findGbifByGbifId, listGbifSources, getGbifSource, removeGbifSource,
  listGbifLibrary, clearGbifFilePath, setGbifFilePath, countOtherGbifFileUses,
  linkGbifToSpecies, listGbifLinks, unlinkGbifSpecies, unlinkGbifSource, setGbifHidden, setGbifUnusable,
  createGbifBookmark, findGbifBookmarkByUrl, findGbifBookmarkById, listGbifBookmarks, removeGbifBookmark,
};
