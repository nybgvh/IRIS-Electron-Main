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
    // A database file with a library row and without the three new tables.
    const file = path.join(dir, "redlist.db");
    const SQL = await require("sql.js")();
    const made = new SQL.Database(fs.readFileSync(path.join(userData, "redlist.db")));
    made.run("DROP TABLE gbif_species_links; DROP TABLE gbif_tray_hidden; DROP TABLE gbif_unusable;");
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
    assert.equal(fresh.listGbifLibrary(1, "/r")[0].unusable, 0);
    fresh.setGbifUnusable(1, [row.id], true);
    assert.equal(fresh.listGbifLibrary(1, "/r")[0].unusable, 1);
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

test("links and hidden flags belong to one user, even in a shared folder", async () => {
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
  assert.deepEqual(await savedRows("SELECT user_id FROM gbif_tray_hidden WHERE gbif_source_id=?", [theirs.id]), []);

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

// A library row of `user` in root whose file GBIF_<id><ext> holds `bytes`
// (no file if null).
function libraryImage(user, root, bytes = JPEG, ext = ".jpg") {
  const gbifId = String(nextGbifId++);
  const filePath = path.join(root, "_gbif", `GBIF_${gbifId}${ext}`);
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

test("list() says which rows have a library file that can go into a species project", () => {
  const root = makeRoot();
  const jpg = libraryImage(alice, root, JPEG), png = libraryImage(alice, root, PNG, ".png");
  const gif = libraryImage(alice, root, GIF, ".gif");
  const gone = libraryImage(alice, root, null);
  const removed = libraryImage(alice, root, JPEG);
  db.clearGbifFilePath(alice.id, removed.id);
  const outside = db.createGbifSource({ user_id: alice.id, root_dir: root, gbif_id: String(nextGbifId++),
    file_path: path.join(root, "elsewhere.jpg") });
  fs.writeFileSync(path.join(root, "elsewhere.jpg"), JPEG);
  const marked = libraryImage(alice, root, GIF, ".jpg"); // left out of a species project for its bytes
  db.setGbifUnusable(alice.id, [marked.id], true);
  const usable = new Map(gbif.list(alice, root).map(r => [r.id, r.usable]));
  assert.deepEqual([jpg, png, gif, gone, removed, outside, marked].map(r => usable.get(r.id)),
    [true, true, false, false, false, false, false]);
  assert.ok(gbif.list(alice, root).every(r => !("unusable" in r)));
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

// ── copyIntoSpecies ───────────────────────────────────────────────────────────

const imageNormalize = require("./image-normalize");

// encodeJpeg needs Electron's nativeImage, so tests swap in a stand-in.
async function withEncoder(encode, fn) {
  const real = imageNormalize.encodeJpeg;
  imageNormalize.encodeJpeg = encode;
  try { await fn(); } finally { imageNormalize.encodeJpeg = real; }
}

// A real 3 x 2 TIFF (big-endian, as UTIF writes it).
function tinyTiff() {
  const UTIF = require("utif2");
  return Buffer.from(UTIF.encodeImage(new Uint8Array(3 * 2 * 4).fill(200), 3, 2));
}

// Every file under root except those in the species' pics/, with its bytes.
function snapshot(root, except) {
  const out = {};
  for (const f of listTree(root)) {
    const p = path.join(root, f);
    if (except && p.startsWith(except + path.sep)) continue;
    out[f] = fs.statSync(p).isFile() ? fs.readFileSync(p).toString("base64") : "dir";
  }
  return out;
}

function newPics(root, name = "Quercus_alba") {
  const pics = path.join(root, name, "pics");
  fs.mkdirSync(pics, { recursive: true });
  return pics;
}

test("copyIntoSpecies copies this user's rows under their real extension and leaves the library as it was", async () => {
  const root = makeRoot();
  const jpg = libraryImage(alice, root, JPEG);
  const png = libraryImage(alice, root, PNG, ".png");
  const oldPng = libraryImage(alice, root, PNG, ".jpg");  // an old row: PNG bytes named .jpg
  const webp = libraryImage(alice, root, WEBP, ".webp");

  const pics = newPics(root);
  const before = snapshot(root, pics);
  const result = await gbif.copyIntoSpecies(alice, root, [jpg.id, png.id, oldPng.id, webp.id, jpg.id], pics);

  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.copied, [
    { sourceId: jpg.id, fileName: `GBIF_${jpg.gbif_id}.jpg` },
    { sourceId: png.id, fileName: `GBIF_${png.gbif_id}.png` },
    { sourceId: oldPng.id, fileName: `GBIF_${oldPng.gbif_id}.png` },
    { sourceId: webp.id, fileName: `GBIF_${webp.gbif_id}.webp` },
  ]);
  assert.deepEqual(fs.readFileSync(path.join(pics, `GBIF_${jpg.gbif_id}.jpg`)), JPEG);
  assert.deepEqual(fs.readFileSync(path.join(pics, `GBIF_${png.gbif_id}.png`)), PNG);
  assert.deepEqual(fs.readFileSync(path.join(pics, `GBIF_${oldPng.gbif_id}.png`)), PNG);
  assert.deepEqual(fs.readFileSync(path.join(pics, `GBIF_${webp.gbif_id}.webp`)), WEBP);
  // Copies, not links or moves: the library files are untouched and separate.
  assert.deepEqual(snapshot(root, pics), before);
  assert.notEqual(fs.statSync(path.join(pics, `GBIF_${png.gbif_id}.png`)).ino, fs.statSync(png.file_path).ino);
});

test("copyIntoSpecies refuses rows of another user or another folder and writes only into pics/", async () => {
  const root = makeRoot(), other = makeRoot();
  const mine = libraryImage(alice, root), bobs = libraryImage(bob, root), elsewhere = libraryImage(alice, other);
  const pics = newPics(root);
  const before = { root: snapshot(root, pics), other: snapshot(other) };
  const result = await gbif.copyIntoSpecies(alice, root, [bobs.id, elsewhere.id, 987654, mine.id], pics);
  assert.deepEqual(result.copied, [{ sourceId: mine.id, fileName: `GBIF_${mine.gbif_id}.jpg` }]);
  assert.deepEqual(result.missing.map(m => m.sourceId), [bobs.id, elsewhere.id, 987654]);
  for (const m of result.missing) assert.equal(m.reason, "This image is not in the library of this output folder.");
  assert.deepEqual(fs.readdirSync(pics), [`GBIF_${mine.gbif_id}.jpg`]);
  assert.deepEqual(snapshot(root, pics), before.root);
  assert.deepEqual(snapshot(other), before.other);
});

test("copyIntoSpecies never reads a file outside the library folder", async () => {
  const root = makeRoot();
  const elsewhere = path.join(root, "Quercus_rubra", "pics");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, "mine.jpg"), JPEG);
  const outside = [
    path.join(elsewhere, "mine.jpg"),                        // another species' image
    path.join(root, "_gbif", "..", "Quercus_rubra", "pics", "mine.jpg"),
    path.join(root, "_gbif", "sub", "GBIF_1.jpg"),
    "_gbif/GBIF_2.jpg",                                       // relative
  ];
  const rows = outside.map(filePath =>
    db.createGbifSource({ user_id: alice.id, root_dir: root, gbif_id: String(nextGbifId++), file_path: filePath }));
  fs.mkdirSync(path.join(root, "_gbif", "sub"));
  fs.writeFileSync(path.join(root, "_gbif", "sub", "GBIF_1.jpg"), JPEG);
  const pics = newPics(root);
  const result = await gbif.copyIntoSpecies(alice, root, rows.map(r => r.id), pics);
  assert.deepEqual(result.copied, []);
  for (const m of result.missing) assert.equal(m.reason, "A library image is not in the library folder (_gbif).");
  assert.deepEqual(fs.readdirSync(pics), []);
});

test("copyIntoSpecies lists GIFs, missing, removed and unreadable files, and never overwrites", async () => {
  const root = makeRoot();
  const gif = libraryImage(alice, root, GIF);
  const gone = libraryImage(alice, root, null);
  const removed = libraryImage(alice, root, JPEG);
  db.clearGbifFilePath(alice.id, removed.id);
  const html = libraryImage(alice, root, Buffer.from("<!DOCTYPE html><html>blocked</html>"));
  const tiny = libraryImage(alice, root, Buffer.from([0xff, 0xd8, 0xff]));
  const taken = libraryImage(alice, root, JPEG);
  const linked = libraryImage(alice, root, null);
  fs.symlinkSync(taken.file_path, linked.file_path);
  const pics = newPics(root);
  fs.writeFileSync(path.join(pics, `GBIF_${taken.gbif_id}.jpg`), "the user's own file");

  const result = await gbif.copyIntoSpecies(alice, root, [gif, gone, removed, html, tiny, taken, linked].map(r => r.id), pics);
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.missing, [
    { sourceId: gif.id, reason: "GIF images cannot be transcribed.", unusable: true },
    { sourceId: gone.id, reason: "An image file is missing from the library folder." },
    { sourceId: removed.id, reason: "A library image was removed from the library folder." },
    { sourceId: html.id, reason: "A library file is not an image.", unusable: true },
    { sourceId: tiny.id, reason: "A library file is not an image.", unusable: true },
    { sourceId: taken.id, reason: `A file named GBIF_${taken.gbif_id}.jpg is already in the project.` },
    { sourceId: linked.id, reason: "A library file is not a regular file." },
  ]);
  assert.equal(fs.readFileSync(path.join(pics, `GBIF_${taken.gbif_id}.jpg`), "utf8"), "the user's own file");
  assert.deepEqual(fs.readdirSync(pics), [`GBIF_${taken.gbif_id}.jpg`]);
});

test("copyIntoSpecies converts a TIFF library file to JPEG, and lists one it cannot convert", async () => {
  const root = makeRoot();
  const tiff = libraryImage(alice, root, tinyTiff());              // an old row from before TIFF was converted
  const broken = libraryImage(alice, root, tinyTiff());
  const pics = newPics(root);
  let decoded = null;
  await withEncoder(d => { decoded = d; return JPEG; }, async () => {
    const result = await gbif.copyIntoSpecies(alice, root, [tiff.id], pics);
    assert.deepEqual(result, { copied: [{ sourceId: tiff.id, fileName: `GBIF_${tiff.gbif_id}.jpg` }], missing: [] });
  });
  await withEncoder(() => { throw new Error("encoder broke"); }, async () => {
    const result = await gbif.copyIntoSpecies(alice, root, [broken.id], pics);
    assert.deepEqual(result, { copied: [], missing: [
      { sourceId: broken.id, reason: "A TIFF image could not be converted to JPEG (encoder broke)." },
    ] });
  });
  assert.equal(decoded.width, 3);
  assert.equal(decoded.height, 2);
  assert.deepEqual(fs.readdirSync(pics), [`GBIF_${tiff.gbif_id}.jpg`]);
  assert.deepEqual(fs.readFileSync(path.join(pics, `GBIF_${tiff.gbif_id}.jpg`)), JPEG);
  assert.deepEqual(fs.readFileSync(tiff.file_path), tinyTiff());
  assert.deepEqual(fs.readFileSync(broken.file_path), tinyTiff());
});

test("a copy that fails halfway is removed and the error is passed on", async () => {
  const root = makeRoot();
  const a = libraryImage(alice, root, JPEG), b = libraryImage(alice, root, PNG);
  const pics = newPics(root);
  const real = fs.copyFileSync;
  fs.copyFileSync = function (src, dest, mode) {
    if (src === b.file_path) { fs.writeFileSync(dest, "half"); throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }
    return real.call(this, src, dest, mode);
  };
  try { await assert.rejects(gbif.copyIntoSpecies(alice, root, [a.id, b.id], pics), /disk full/); }
  finally { fs.copyFileSync = real; }
  assert.deepEqual(fs.readdirSync(pics), [`GBIF_${a.gbif_id}.jpg`]);
  assert.deepEqual(fs.readFileSync(b.file_path), PNG);
});

test("checkCopyable splits the ids without writing anything, and checks the arguments", () => {
  const root = makeRoot();
  const ok = libraryImage(alice, root, JPEG), gif = libraryImage(alice, root, GIF), bobs = libraryImage(bob, root);
  const before = snapshot(root);
  const plan = gbif.checkCopyable(alice, root, [ok.id, gif.id, bobs.id, ok.id]);
  assert.deepEqual(plan, {
    root, copyable: [ok.id],
    missing: [
      { sourceId: gif.id, reason: "GIF images cannot be transcribed.", unusable: true },
      { sourceId: bobs.id, reason: "This image is not in the library of this output folder." },
    ],
  });
  assert.deepEqual(snapshot(root), before);
  assert.throws(() => gbif.checkCopyable(alice, "  ", [ok.id]), /No output folder is open/);
  assert.throws(() => gbif.checkCopyable(alice, root, []), /No library images were selected/);
  assert.throws(() => gbif.checkCopyable(alice, root, [String(ok.id)]), /Invalid library image id/);
  // Only a change to the selection has a size limit, not a species project.
  assert.deepEqual(gbif.checkCopyable(alice, root, Array(5001).fill(ok.id)), { root, copyable: [ok.id], missing: [] });
});

test("writeSpeciesSources records where each copy came from and never overwrites", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root, JPEG), b = libraryImage(alice, root, PNG);
  const dir = path.join(root, "Quercus_alba");
  fs.mkdirSync(dir);
  gbif.writeSpeciesSources(alice, dir, [
    { sourceId: a.id, fileName: `GBIF_${a.gbif_id}.jpg` },
    { sourceId: b.id, fileName: `GBIF_${b.gbif_id}.png` },
    { sourceId: libraryImage(bob, root).id, fileName: "GBIF_1.jpg" }, // not Alice's: left out
  ]);
  const file = path.join(dir, "vv_run", "gbif_sources.json");
  const entry = r => ({
    gbif_id: r.gbif_id, occurrence_url: r.occurrence_url, image_url: r.image_url,
    scientific_name: r.scientific_name, catalog_number: r.catalog_number, country: r.country, citation: r.citation,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")),
    { [`GBIF_${a.gbif_id}`]: entry(a), [`GBIF_${b.gbif_id}`]: entry(b) });
  const written = fs.readFileSync(file);
  assert.throws(() => gbif.writeSpeciesSources(alice, dir, []), { code: "EEXIST" });
  assert.deepEqual(fs.readFileSync(file), written);

  // A write that fails halfway leaves no partial file.
  const other = path.join(root, "Quercus_rubra");
  fs.mkdirSync(other);
  const real = fs.writeFileSync;
  fs.writeFileSync = function (target, data, ...rest) {
    if (!String(target).endsWith("gbif_sources.json")) return real.call(this, target, data, ...rest);
    real.call(this, target, String(data).slice(0, 10), ...rest);
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  };
  try { assert.throws(() => gbif.writeSpeciesSources(alice, other, [{ sourceId: a.id, fileName: "GBIF_1.jpg" }]), /disk full/); }
  finally { fs.writeFileSync = real; }
  assert.deepEqual(fs.readdirSync(path.join(other, "vv_run")), []);
});

// ── remove ────────────────────────────────────────────────────────────────────

// Rows of a table as saved on disk (the library's own queries hide some).
async function savedRows(sql, params = []) {
  const SQL = await require("sql.js")();
  const saved = new SQL.Database(fs.readFileSync(path.join(userData, "redlist.db")));
  const out = [];
  const st = saved.prepare(sql);
  st.bind(params);
  while (st.step()) out.push(st.getAsObject());
  st.free();
  saved.close();
  return out;
}

test("remove() of a row in no species deletes its file, row, hidden flag, unusable mark and stale links", async () => {
  const root = makeRoot();
  const a = libraryImage(alice, root), b = libraryImage(alice, root);
  addSpecies(alice.id, root, "Quercus_alba"); // its folder is gone, so the link is stale
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", `GBIF_${a.gbif_id}.jpg`);
  gbif.setHidden(alice, root, [a.id], true);
  db.setGbifUnusable(alice.id, [a.id], true);

  assert.deepEqual(gbif.remove(alice, a.id), { ok: true });
  assert.equal(fs.existsSync(a.file_path), false);
  assert.equal(db.getGbifSource(alice.id, a.id), null);
  assert.deepEqual(await savedRows("SELECT * FROM gbif_tray_hidden WHERE gbif_source_id=?", [a.id]), []);
  assert.deepEqual(await savedRows("SELECT * FROM gbif_unusable WHERE gbif_source_id=?", [a.id]), []);
  assert.deepEqual(await savedRows("SELECT * FROM gbif_species_links WHERE gbif_source_id=?", [a.id]), []);
  assert.deepEqual(fs.readFileSync(b.file_path), JPEG);
  assert.deepEqual(gbif.list(alice, root).map(r => r.id), [b.id]);
});

test("remove() never deletes a file outside the row's library folder", () => {
  const root = makeRoot();
  const pics = newPics(root, "Quercus_rubra");
  const theirs = path.join(pics, "GBIF_1.jpg");
  fs.writeFileSync(theirs, JPEG);
  const otherRoot = makeRoot();
  const otherLibrary = path.join(otherRoot, "_gbif", "GBIF_2.jpg");
  fs.writeFileSync(otherLibrary, JPEG);
  for (const filePath of [theirs, path.join(root, "_gbif", "..", "Quercus_rubra", "pics", "GBIF_1.jpg"), otherLibrary]) {
    const row = db.createGbifSource({ user_id: alice.id, root_dir: root, gbif_id: String(nextGbifId++), file_path: filePath });
    assert.deepEqual(gbif.remove(alice, row.id), { ok: true });
    assert.equal(db.getGbifSource(alice.id, row.id), null);
  }
  assert.deepEqual(fs.readFileSync(theirs), JPEG);
  assert.deepEqual(fs.readFileSync(otherLibrary), JPEG);
});

test("remove() of a row in a species keeps its citation and the species' copy", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  const copy = `GBIF_${a.gbif_id}.jpg`;
  speciesWith(alice, root, "Quercus_alba", [copy]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", copy);

  assert.deepEqual(gbif.remove(alice, a.id), { ok: true, kept: true, species: ["Quercus_alba"] });
  assert.equal(fs.existsSync(a.file_path), false);
  assert.ok(fs.existsSync(path.join(root, "Quercus_alba", "pics", copy)));
  const [row] = gbif.list(alice, root);
  assert.equal(row.id, a.id);
  assert.equal(row.file_path, null);
  assert.equal(row.citation, a.citation);
  assert.deepEqual(row.species, ["Quercus_alba"]);
  // Removing it again changes nothing.
  assert.deepEqual(gbif.remove(alice, a.id), { ok: true, kept: true, species: ["Quercus_alba"] });
  assert.equal(gbif.list(alice, root)[0].citation, a.citation);
});

test("remove() keeps the citation of a row whose species' pics/ folder cannot be read", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  const copy = `GBIF_${a.gbif_id}.jpg`;
  speciesWith(alice, root, "Quercus_alba", [copy]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", copy);
  const pics = path.join(root, "Quercus_alba", "pics");
  fs.chmodSync(pics, 0o000);
  try {
    assert.deepEqual(gbif.list(alice, root)[0].species, ["Quercus_alba"]);
    assert.deepEqual(gbif.remove(alice, a.id), { ok: true, kept: true, species: ["Quercus_alba"] });
  } finally { fs.chmodSync(pics, 0o755); }
  assert.equal(db.getGbifSource(alice.id, a.id).citation, a.citation);
  assert.ok(fs.existsSync(path.join(pics, copy)));
});

test("remove() changes nothing while the row's output folder is unavailable", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  const copy = `GBIF_${a.gbif_id}.jpg`;
  speciesWith(alice, root, "Quercus_alba", [copy]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", copy);
  // The drive or share that holds the folder is disconnected.
  const away = `${root}-away`;
  fs.renameSync(root, away);
  try {
    assert.throws(() => gbif.remove(alice, a.id), /The output folder .* is not available/);
  } finally { fs.renameSync(away, root); }
  const row = db.getGbifSource(alice.id, a.id);
  assert.equal(row.file_path, a.file_path);
  assert.equal(row.citation, a.citation);
  assert.deepEqual(db.listGbifLinks(alice.id, root).filter(l => l.gbif_source_id === a.id).map(l => l.species_name), ["Quercus_alba"]);
  assert.deepEqual(fs.readFileSync(a.file_path), JPEG);
  assert.ok(fs.existsSync(path.join(root, "Quercus_alba", "pics", copy)));
  assert.deepEqual(gbif.list(alice, root)[0].species, ["Quercus_alba"]);
});

test("remove() changes nothing while the output folder is an empty mount point", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  const copy = `GBIF_${a.gbif_id}.jpg`;
  speciesWith(alice, root, "Quercus_alba", [copy]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", copy);
  const kept = libraryImage(alice, root);
  speciesWith(alice, root, "Quercus_rubra", [`GBIF_${kept.gbif_id}.jpg`]);
  db.linkGbifToSpecies(alice.id, root, kept.id, "Quercus_rubra", `GBIF_${kept.gbif_id}.jpg`);
  db.clearGbifFilePath(alice.id, kept.id); // kept only as a citation
  // The share is disconnected and leaves its mount point behind, empty.
  const away = `${root}-away`;
  fs.renameSync(root, away);
  fs.mkdirSync(root);
  try {
    assert.throws(() => gbif.remove(alice, a.id), /The output folder .* is not available/);
    assert.throws(() => gbif.remove(alice, kept.id), /The output folder .* is not available/);
  } finally { fs.rmdirSync(root); fs.renameSync(away, root); }
  for (const [r, file] of [[a, a.file_path], [kept, null]]) {
    const row = db.getGbifSource(alice.id, r.id);
    assert.equal(row.file_path, file);
    assert.equal(row.citation, r.citation);
  }
  assert.deepEqual(db.listGbifLinks(alice.id, root).map(l => l.gbif_source_id).sort(), [a.id, kept.id].sort());
  assert.deepEqual(fs.readFileSync(a.file_path), JPEG);
  assert.ok(fs.existsSync(path.join(root, "Quercus_alba", "pics", copy)));
});

test("remove() of a row whose species was deleted outside the app still frees it", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  speciesWith(alice, root, "Quercus_alba", [`GBIF_${a.gbif_id}.jpg`]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", `GBIF_${a.gbif_id}.jpg`);
  fs.rmSync(path.join(root, "Quercus_alba"), { recursive: true }); // its DB row stays
  assert.deepEqual(gbif.remove(alice, a.id), { ok: true });
  assert.equal(db.getGbifSource(alice.id, a.id), null);
  assert.equal(fs.existsSync(a.file_path), false);
});

test("remove() of a linked row frees it after its species and the library folder were deleted outside the app", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  speciesWith(alice, root, "Quercus_alba", [`GBIF_${a.gbif_id}.jpg`]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", `GBIF_${a.gbif_id}.jpg`);
  const cited = libraryImage(alice, root);
  speciesWith(alice, root, "Quercus_coccinea", [`GBIF_${cited.gbif_id}.jpg`]);
  db.linkGbifToSpecies(alice.id, root, cited.id, "Quercus_coccinea", `GBIF_${cited.gbif_id}.jpg`);
  db.clearGbifFilePath(alice.id, cited.id); // kept only as a citation
  speciesWith(alice, root, "Quercus_rubra", ["own_photo.jpg"]);
  for (const dir of ["_gbif", "Quercus_alba", "Quercus_coccinea"]) fs.rmSync(path.join(root, dir), { recursive: true });

  for (const r of [a, cited]) {
    assert.deepEqual(gbif.remove(alice, r.id), { ok: true });
    assert.equal(db.getGbifSource(alice.id, r.id), null);
    assert.deepEqual(db.listGbifLinks(alice.id, root).filter(l => l.gbif_source_id === r.id), []);
  }
  assert.ok(fs.existsSync(path.join(root, "Quercus_rubra", "pics", "own_photo.jpg")));
});

test("remove() keeps a library file that another account's row still uses", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  const b = db.createGbifSource({ user_id: bob.id, root_dir: root, gbif_id: a.gbif_id, file_path: a.file_path, citation: "Bob's" });

  assert.deepEqual(gbif.remove(alice, a.id), { ok: true });
  assert.equal(db.getGbifSource(alice.id, a.id), null);
  assert.deepEqual(fs.readFileSync(a.file_path), JPEG);
  assert.deepEqual(gbif.list(bob, root).map(r => [r.id, r.file_path, r.citation]), [[b.id, a.file_path, "Bob's"]]);
  // The last user of the file deletes it.
  assert.deepEqual(gbif.remove(bob, b.id), { ok: true });
  assert.equal(fs.existsSync(a.file_path), false);
});

test("remove() of a linked row whose file is shared keeps both the file and the citation", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  db.createGbifSource({ user_id: bob.id, root_dir: root, gbif_id: a.gbif_id, file_path: a.file_path });
  speciesWith(alice, root, "Quercus_alba", [`GBIF_${a.gbif_id}.jpg`]);
  db.linkGbifToSpecies(alice.id, root, a.id, "Quercus_alba", `GBIF_${a.gbif_id}.jpg`);
  assert.deepEqual(gbif.remove(alice, a.id), { ok: true, kept: true, species: ["Quercus_alba"], fileKept: "shared" });
  assert.deepEqual(fs.readFileSync(a.file_path), JPEG);
  assert.equal(db.getGbifSource(alice.id, a.id).file_path, null);
});

test("remove() of a linked row whose file is outside the library folder says the file stayed", () => {
  const root = makeRoot();
  const pics = newPics(root, "Quercus_rubra");
  const theirs = path.join(pics, "GBIF_1.jpg");
  fs.writeFileSync(theirs, JPEG);
  const row = db.createGbifSource({ user_id: alice.id, root_dir: root, gbif_id: String(nextGbifId++), file_path: theirs });
  speciesWith(alice, root, "Quercus_alba", ["GBIF_1.jpg"]);
  db.linkGbifToSpecies(alice.id, root, row.id, "Quercus_alba", "GBIF_1.jpg");
  assert.deepEqual(gbif.remove(alice, row.id), { ok: true, kept: true, species: ["Quercus_alba"], fileKept: "outside" });
  assert.deepEqual(fs.readFileSync(theirs), JPEG);
});

test("remove() says when the library file could not be deleted", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const root = makeRoot();
  const linked = libraryImage(alice, root), loose = libraryImage(alice, root);
  speciesWith(alice, root, "Quercus_alba", [`GBIF_${linked.gbif_id}.jpg`]);
  db.linkGbifToSpecies(alice.id, root, linked.id, "Quercus_alba", `GBIF_${linked.gbif_id}.jpg`);
  const library = path.join(root, "_gbif");
  fs.chmodSync(library, 0o555); // files in it cannot be deleted
  let kept, removed;
  try {
    kept = gbif.remove(alice, linked.id);
    removed = gbif.remove(alice, loose.id);
  } finally { fs.chmodSync(library, 0o755); }
  assert.deepEqual(kept, { ok: true, kept: true, species: ["Quercus_alba"], fileKept: "in-use", file: linked.file_path, code: "EACCES" });
  assert.deepEqual(removed, { ok: true, fileKept: "in-use", file: loose.file_path, code: "EACCES" });
  assert.deepEqual(fs.readFileSync(linked.file_path), JPEG);
  assert.deepEqual(fs.readFileSync(loose.file_path), JPEG);
  assert.equal(db.getGbifSource(alice.id, linked.id).citation, linked.citation);
});

test("remove() refuses another user's row and changes nothing", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  assert.throws(() => gbif.remove(bob, a.id), /GBIF reference not found/);
  assert.deepEqual(fs.readFileSync(a.file_path), JPEG);
  assert.equal(db.getGbifSource(alice.id, a.id).file_path, a.file_path);
});
