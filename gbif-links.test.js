const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const db = require("./database");

let userData;
test.before(async () => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "iris-links-db-"));
  await db.init(userData);
});
test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

// Library rows are made here directly, as saveImport() would make them.
let nextGbifId = 1000;
function addSource(userId, rootDir, extra = {}) {
  const gbifId = String(nextGbifId++);
  return db.createGbifSource({
    user_id: userId, root_dir: rootDir, gbif_id: gbifId,
    file_path: path.join(rootDir, "_gbif", `GBIF_${gbifId}.jpg`),
    citation: `Citation ${gbifId}`, raw_json: JSON.stringify({ key: gbifId }), ...extra,
  });
}
const addSpecies = (userId, rootDir, name) =>
  db.upsertSpecies({ userId, name, displayName: name, rootDir, specimenCount: 0, hasSummary: false });

// ── database.js ───────────────────────────────────────────────────────────────

test("a database made before these tables opens and gains them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-links-old-"));
  const key = require.resolve("./database");
  const shared = require.cache[key];
  try {
    // A database file with a library row and without the two new tables.
    const file = path.join(dir, "redlist.db");
    const SQL = await require("sql.js")();
    const made = new SQL.Database(fs.readFileSync(path.join(userData, "redlist.db")));
    made.run("DROP TABLE gbif_species_links; DROP TABLE gbif_tray_hidden;");
    made.run("INSERT INTO gbif_sources (user_id, root_dir, gbif_id, file_path) VALUES (1, '/r', '5', '/r/_gbif/GBIF_5.jpg')");
    fs.writeFileSync(file, Buffer.from(made.export()));
    const old = new SQL.Database(fs.readFileSync(file));
    assert.deepEqual(old.exec("SELECT name FROM sqlite_master WHERE name LIKE 'gbif_%' AND type='table' ORDER BY name")[0].values,
      [["gbif_bookmarks"], ["gbif_sources"]]);

    delete require.cache[key];
    const fresh = require("./database");
    await fresh.init(dir);
    const [row] = fresh.listGbifLibrary(1, "/r");
    assert.equal(row.gbif_id, "5");
    assert.equal(row.hidden, 0);
    fresh.linkGbifToSpecies(1, "/r", row.id, "Quercus_alba", "GBIF_5.jpg");
    fresh.setGbifHidden(1, [row.id], true);
    assert.equal(fresh.listGbifLibrary(1, "/r")[0].hidden, 1);
  } finally {
    require.cache[key] = shared;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the library list leaves out raw_json and says which rows are hidden", () => {
  const a = addSource(1, "/lib"), b = addSource(1, "/lib");
  assert.ok(db.getGbifSource(1, a.id).raw_json);
  db.setGbifHidden(1, [b.id], true);
  const rows = db.listGbifLibrary(1, "/lib");
  assert.ok(rows.every(r => !("raw_json" in r)));
  assert.equal(rows.find(r => r.id === a.id).hidden, 0);
  assert.equal(rows.find(r => r.id === b.id).hidden, 1);
  assert.equal(rows.find(r => r.id === a.id).citation, a.citation);
  db.setGbifHidden(1, [b.id], false);
  assert.equal(db.listGbifLibrary(1, "/lib").find(r => r.id === b.id).hidden, 0);
});

test("links and hidden flags belong to one user, even in a shared folder", () => {
  const root = "/shared";
  const mine = addSource(1, root), theirs = addSource(2, root);
  addSpecies(1, root, "Quercus_alba");
  addSpecies(2, root, "Quercus_alba");

  db.linkGbifToSpecies(1, root, mine.id, "Quercus_alba", "GBIF_a.jpg");
  db.setGbifHidden(1, [mine.id], true);
  // Another user's row can be neither linked nor hidden by this user.
  db.linkGbifToSpecies(1, root, theirs.id, "Quercus_alba", "GBIF_b.jpg");
  db.setGbifHidden(1, [theirs.id], true);

  assert.deepEqual(db.listGbifLinks(1, root),
    [{ gbif_source_id: mine.id, species_name: "Quercus_alba", file_name: "GBIF_a.jpg" }]);
  assert.deepEqual(db.listGbifLinks(2, root), []);
  assert.deepEqual(db.listGbifLibrary(2, root).map(r => [r.id, r.hidden]), [[theirs.id, 0]]);
  assert.deepEqual(db.listGbifLibrary(1, root).map(r => [r.id, r.hidden]), [[mine.id, 1]]);

  // Unlinking by another user's id changes nothing.
  db.unlinkGbifSource(2, mine.id);
  db.unlinkGbifSpecies(2, root, "Quercus_alba");
  assert.equal(db.listGbifLinks(1, root).length, 1);
});

test("a row is linked only within its own folder", () => {
  const row = addSource(1, "/one");
  addSpecies(1, "/two", "Quercus_alba");
  db.linkGbifToSpecies(1, "/two", row.id, "Quercus_alba", "GBIF_x.jpg");
  assert.deepEqual(db.listGbifLinks(1, "/two"), []);
  assert.deepEqual(db.listGbifLinks(1, "/one"), []);
});

test("links of a species that no longer exists are left out", () => {
  const root = "/gone";
  const row = addSource(1, root);
  addSpecies(1, root, "Quercus_alba");
  db.linkGbifToSpecies(1, root, row.id, "Quercus_alba", "GBIF_1.jpg");
  db.linkGbifToSpecies(1, root, row.id, "Quercus_rubra", "GBIF_1.jpg"); // never created
  assert.deepEqual(db.listGbifLinks(1, root).map(l => l.species_name), ["Quercus_alba"]);
  db.deleteSpeciesRows(1, "Quercus_alba", root);
  assert.deepEqual(db.listGbifLinks(1, root), []);
});

test("linking again updates the file name, and unlinking removes only what it names", () => {
  const root = "/relink";
  const a = addSource(1, root), b = addSource(1, root);
  addSpecies(1, root, "Quercus_alba");
  addSpecies(1, root, "Quercus_rubra");
  db.linkGbifToSpecies(1, root, a.id, "Quercus_alba", "old.jpg");
  db.linkGbifToSpecies(1, root, a.id, "Quercus_alba", "GBIF_a.png");
  db.linkGbifToSpecies(1, root, a.id, "Quercus_rubra", "GBIF_a.png");
  db.linkGbifToSpecies(1, root, b.id, "Quercus_alba", "GBIF_b.jpg");
  const links = () => db.listGbifLinks(1, root).map(l => `${l.gbif_source_id === a.id ? "a" : "b"}:${l.species_name}:${l.file_name}`);
  assert.deepEqual(links(), ["a:Quercus_alba:GBIF_a.png", "b:Quercus_alba:GBIF_b.jpg", "a:Quercus_rubra:GBIF_a.png"]);
  db.unlinkGbifSpecies(1, root, "Quercus_alba");
  assert.deepEqual(links(), ["a:Quercus_rubra:GBIF_a.png"]);
  db.unlinkGbifSource(1, a.id);
  assert.deepEqual(links(), []);
});

test("other rows that use the same file are counted, of any user, ignoring letter case", () => {
  const mine = addSource(1, "/count");
  assert.equal(db.countOtherGbifFileUses(mine.id, mine.file_path), 0);
  const theirs = addSource(2, "/count", { gbif_id: mine.gbif_id, file_path: mine.file_path.toUpperCase() });
  assert.equal(db.countOtherGbifFileUses(mine.id, mine.file_path), 1);
  assert.equal(db.countOtherGbifFileUses(theirs.id, theirs.file_path), 1);
  db.clearGbifFilePath(2, theirs.id);
  assert.equal(db.countOtherGbifFileUses(mine.id, mine.file_path), 0);
  assert.equal(db.getGbifSource(2, theirs.id).citation, theirs.citation);
});

test("hiding and linking many rows saves the database once", () => {
  const root = "/many";
  const rows = Array.from({ length: 20 }, () => addSource(1, root));
  addSpecies(1, root, "Quercus_alba");
  const file = path.join(userData, "redlist.db");
  const writeFileSync = fs.writeFileSync;
  let saves = 0;
  fs.writeFileSync = function (target, ...rest) {
    if (target === file) saves++;
    return writeFileSync.call(this, target, ...rest);
  };
  try {
    db.setGbifHidden(1, rows.map(r => r.id), true);
    assert.equal(saves, 1);
    db.transaction(() => {
      for (const r of rows) db.linkGbifToSpecies(1, root, r.id, "Quercus_alba", `GBIF_${r.gbif_id}.jpg`);
      db.setGbifHidden(1, rows.map(r => r.id), false);
    });
    assert.equal(saves, 2);
  } finally { fs.writeFileSync = writeFileSync; }
  assert.equal(db.listGbifLinks(1, root).length, 20);
  assert.ok(db.listGbifLibrary(1, root).every(r => r.hidden === 0));
});
