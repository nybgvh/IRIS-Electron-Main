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

// ── gbif-service.js ───────────────────────────────────────────────────────────

const gbif = require("./gbif-service");

const pad = (bytes, n = 32) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(Math.max(0, n - bytes.length))]);
const JPEG = pad([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG  = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const GIF  = pad([...Buffer.from("GIF89a"), 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const WEBP = pad([...Buffer.from("RIFF"), 0x24, 0x00, 0x00, 0x00, ...Buffer.from("WEBPVP8 ")]);

const alice = { id: 11 }, bob = { id: 12 };
const roots = [];
test.after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

// An output folder with a library folder, as saveImport() leaves it.
function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-links-root-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "_gbif"));
  return root;
}

// A library row of `user` in root whose file holds `bytes` (no file if null).
function libraryImage(user, root, bytes = JPEG, name) {
  const gbifId = String(nextGbifId++);
  const filePath = path.join(root, "_gbif", name || `GBIF_${gbifId}.jpg`);
  if (bytes) fs.writeFileSync(filePath, bytes);
  return db.createGbifSource({
    user_id: user.id, root_dir: root, gbif_id: gbifId, file_path: filePath,
    occurrence_url: `https://gbif.org/occurrence/${gbifId}`, image_url: `https://example.org/${gbifId}.jpg`,
    citation: `Test herbarium (2026). https://gbif.org/occurrence/${gbifId}`,
    scientific_name: "Quercus alba L.", catalog_number: `NY${gbifId}`, country: "United States",
    raw_json: JSON.stringify({ key: gbifId }),
  });
}

// A species of root whose pics/ holds copies named `files`.
function speciesWith(user, root, name, files = []) {
  fs.mkdirSync(path.join(root, name, "pics"), { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(root, name, "pics", f), JPEG);
  return addSpecies(user.id, root, name);
}

const listTree = dir => fs.readdirSync(dir, { recursive: true }).map(String).sort();

test("list() names the species that hold each row, per user", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root), b = libraryImage(alice, root), c = libraryImage(bob, root);
  speciesWith(alice, root, "Quercus_alba", [`GBIF_${a.gbif_id}.jpg`]);
  speciesWith(bob, root, "Quercus_alba", [`GBIF_${c.gbif_id}.jpg`]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", `GBIF_${a.gbif_id}.jpg`);
  db.linkGbifToSpecies(bob.id, root, c.id, "Quercus_alba", `GBIF_${c.gbif_id}.jpg`);

  const mine = gbif.list(alice, root);
  assert.deepEqual(mine.map(r => [r.id, r.species, r.hidden]).sort((x, y) => x[0] - y[0]),
    [[a.id, ["Quercus_alba"], false], [b.id, [], false]]);
  assert.ok(mine.every(r => !("raw_json" in r) && r.user_id === alice.id));
  assert.deepEqual(gbif.list(bob, root).map(r => [r.id, r.species]), [[c.id, ["Quercus_alba"]]]);
  // A second user of the same folder sees none of the first user's rows or links.
  assert.deepEqual(gbif.list({ id: 13 }, root), []);
});

test("a species deleted outside the app, or a new one with its name, frees its images", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  const file = `GBIF_${a.gbif_id}.jpg`;
  speciesWith(alice, root, "Quercus_alba", [file]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", file);
  assert.deepEqual(gbif.list(alice, root)[0].species, ["Quercus_alba"]);

  fs.rmSync(path.join(root, "Quercus_alba"), { recursive: true }); // its DB row stays
  assert.ok(db.getSpeciesByName(alice.id, "Quercus_alba", root));
  assert.deepEqual(gbif.list(alice, root)[0].species, []);

  speciesWith(alice, root, "Quercus_alba", ["own_photo.jpg"]); // same name, other images
  assert.deepEqual(gbif.list(alice, root)[0].species, []);
  fs.writeFileSync(path.join(root, "Quercus_alba", "pics", file), JPEG);
  assert.deepEqual(gbif.list(alice, root)[0].species, ["Quercus_alba"]);
});

test("setHidden() hides and shows only this user's rows of this folder", () => {
  const root = makeRoot(), other = makeRoot();
  const a = libraryImage(alice, root), b = libraryImage(bob, root), c = libraryImage(alice, other);
  assert.deepEqual(gbif.setHidden(alice, root, [a.id, b.id, c.id, 999999], true), { ok: true, changed: 1 });
  assert.deepEqual(gbif.list(alice, root).map(r => r.hidden), [true]);
  assert.deepEqual(gbif.list(bob, root).map(r => r.hidden), [false]);
  assert.deepEqual(gbif.list(alice, other).map(r => r.hidden), [false]);
  // Bob cannot show Alice's row again.
  gbif.setHidden(bob, root, [a.id], false);
  assert.deepEqual(gbif.list(alice, root).map(r => r.hidden), [true]);
  gbif.setHidden(alice, root, [a.id], false);
  assert.deepEqual(gbif.list(alice, root).map(r => r.hidden), [false]);
});

test("setHidden() refuses bad arguments", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  assert.throws(() => gbif.setHidden(alice, "", [a.id], true), /No output folder is open/);
  assert.throws(() => gbif.setHidden(alice, root, [], true), /No library images were selected/);
  assert.throws(() => gbif.setHidden(alice, root, "1", true), /No library images were selected/);
  assert.throws(() => gbif.setHidden(alice, root, Array(5001).fill(a.id), true), /At most 5000/);
  for (const bad of [[1.5], ["1"], [0], [-1], [null], [Number.MAX_SAFE_INTEGER + 1]]) {
    assert.throws(() => gbif.setHidden(alice, root, bad, true), /Invalid library image id/, JSON.stringify(bad));
  }
  assert.throws(() => gbif.setHidden(alice, root, [a.id], "yes"), /Invalid hidden flag/);
  assert.equal(gbif.list(alice, root)[0].hidden, false);
});
