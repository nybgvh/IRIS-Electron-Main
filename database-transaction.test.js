const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// database.js keeps one open database per module instance, so each call loads
// a fresh copy. Opening the same folder again reads the file back from disk.
async function openDb(dir) {
  delete require.cache[require.resolve("./database")];
  const db = require("./database");
  await db.init(dir);
  return db;
}

// Counts the saves of `file` while fn runs (persist() writes the whole file).
function countSaves(file, fn) {
  const writeFileSync = fs.writeFileSync;
  let saves = 0;
  fs.writeFileSync = function (target, ...rest) {
    if (target === file) saves++;
    return writeFileSync.call(this, target, ...rest);
  };
  try { fn(); } finally { fs.writeFileSync = writeFileSync; }
  return saves;
}

async function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-tx-db-"));
  try { await fn(await openDb(dir), dir, path.join(dir, "redlist.db")); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const species = name => ({ userId: 1, name, displayName: name, rootDir: "/r", specimenCount: 0, hasSummary: false });
const bookmark = url => ({ user_id: 1, root_dir: "/r", url, label: null });

test("a transaction saves once, after COMMIT, and its rows are on disk", () => withDb(async (db, dir, file) => {
  let savesInside;
  const saves = countSaves(file, () => db.transaction(() => {
    savesInside = countSaves(file, () => {
      db.createGbifBookmark(bookmark("https://www.gbif.org/a"));
      db.createGbifBookmark(bookmark("https://www.gbif.org/b"));
      db.upsertSpecies(species("Quercus_alba"));
    });
  }));
  assert.equal(savesInside, 0);
  assert.equal(saves, 1);
  const again = await openDb(dir);
  assert.equal(again.listGbifBookmarks(1, "/r").length, 2);
  assert.ok(again.getSpeciesByName(1, "Quercus_alba", "/r"));
}));

test("a transaction returns what fn returns", () => withDb(async db => {
  assert.equal(db.transaction(() => db.upsertSpecies(species("Quercus_alba")).name), "Quercus_alba");
}));

test("a throw rolls everything back, saves nothing and is rethrown", () => withDb(async (db, dir, file) => {
  const before = fs.readFileSync(file);
  const boom = new Error("boom");
  const saves = countSaves(file, () => assert.throws(() => db.transaction(() => {
    db.createGbifBookmark(bookmark("https://www.gbif.org/a"));
    db.upsertSpecies(species("Quercus_alba"));
    throw boom;
  }), err => err === boom));
  assert.equal(saves, 0);
  assert.deepEqual(db.listGbifBookmarks(1, "/r"), []);
  assert.equal(db.getSpeciesByName(1, "Quercus_alba", "/r"), null);
  assert.deepEqual(fs.readFileSync(file), before);
  const again = await openDb(dir);
  assert.deepEqual(again.listGbifBookmarks(1, "/r"), []);
  assert.equal(again.getSpeciesByName(1, "Quercus_alba", "/r"), null);
}));

test("a nested transaction joins the outer one and saves only with it", () => withDb(async (db, dir, file) => {
  let savesInside;
  const saves = countSaves(file, () => db.transaction(() => {
    db.createGbifBookmark(bookmark("https://www.gbif.org/a"));
    savesInside = countSaves(file, () => db.transaction(() => {
      db.createGbifBookmark(bookmark("https://www.gbif.org/b"));
    }));
  }));
  assert.equal(savesInside, 0);
  assert.equal(saves, 1);
  assert.equal((await openDb(dir)).listGbifBookmarks(1, "/r").length, 2);
}));

test("an outer throw also rolls back a nested transaction that finished", () => withDb(async (db, dir, file) => {
  const saves = countSaves(file, () => assert.throws(() => db.transaction(() => {
    db.transaction(() => db.createGbifBookmark(bookmark("https://www.gbif.org/a")));
    throw new Error("boom");
  }), /boom/));
  assert.equal(saves, 0);
  assert.deepEqual(db.listGbifBookmarks(1, "/r"), []);
  assert.deepEqual((await openDb(dir)).listGbifBookmarks(1, "/r"), []);
}));

test("a nested throw that the outer fn catches undoes only the nested writes", () => withDb(async (db, dir, file) => {
  const saves = countSaves(file, () => db.transaction(() => {
    db.createGbifBookmark(bookmark("https://www.gbif.org/a"));
    assert.throws(() => db.transaction(() => {
      db.createGbifBookmark(bookmark("https://www.gbif.org/b"));
      throw new Error("boom");
    }), /boom/);
    db.createGbifBookmark(bookmark("https://www.gbif.org/c"));
  }));
  assert.equal(saves, 1);
  const urls = rows => rows.map(r => r.url).sort();
  const expected = ["https://www.gbif.org/a", "https://www.gbif.org/c"];
  assert.deepEqual(urls(db.listGbifBookmarks(1, "/r")), expected);
  assert.deepEqual(urls((await openDb(dir)).listGbifBookmarks(1, "/r")), expected);
}));

test("an fn that returns a promise or thenable is rolled back and refused", () => withDb(async (db, dir, file) => {
  const saves = countSaves(file, () => {
    assert.throws(() => db.transaction(async () => {
      db.createGbifBookmark(bookmark("https://www.gbif.org/a"));
    }), /synchronous/);
    assert.throws(() => db.transaction(() => {
      db.createGbifBookmark(bookmark("https://www.gbif.org/b"));
      return { then() {} };
    }), /synchronous/);
    assert.throws(() => db.transaction(() => {
      db.createGbifBookmark(bookmark("https://www.gbif.org/c"));
      db.transaction(async () => {});
    }), /synchronous/);
  });
  assert.equal(saves, 0);
  assert.deepEqual(db.listGbifBookmarks(1, "/r"), []);
  // No transaction was left open: a new one commits and saves as usual.
  assert.equal(countSaves(file, () => db.transaction(() => db.createGbifBookmark(bookmark("https://www.gbif.org/d")))), 1);
  assert.equal((await openDb(dir)).listGbifBookmarks(1, "/r").length, 1);
}));

test("outside a transaction every write still saves at once", () => withDb(async (db, dir, file) => {
  const saves = countSaves(file, () => {
    db.createGbifBookmark(bookmark("https://www.gbif.org/a"));
    db.upsertSpecies(species("Quercus_alba"));
  });
  assert.equal(saves, 2);
  const again = await openDb(dir);
  assert.equal(again.listGbifBookmarks(1, "/r").length, 1);
  assert.ok(again.getSpeciesByName(1, "Quercus_alba", "/r"));
}));

const FIELDS = ["scientific_name", "country", "state_province", "locality", "habitat", "specimen_description",
  "min_elevation", "max_elevation", "collection_date", "decimal_latitude", "decimal_longitude",
  "gps_confidence", "additional_text", "ocr_text"];
const specimen = stem => ({ source_image: stem, filename: `${stem}.json`, ...Object.fromEntries(FIELDS.map(f => [f, null])) });

test("upsertSpecimens and upsertPics save once per call and replace the rows", () => withDb(async (db, dir, file) => {
  const row = db.upsertSpecies(species("Quercus_alba"));
  const stems = Array.from({ length: 25 }, (_, i) => `img${i}`);
  const pics = Object.fromEntries(stems.map(s => [s, `/r/Quercus_alba/pics/${s}.jpg`]));
  assert.equal(countSaves(file, () => db.upsertSpecimens(row.id, stems.map(specimen))), 1);
  assert.equal(countSaves(file, () => db.upsertPics(row.id, pics)), 1);
  assert.equal(countSaves(file, () => db.upsertSpecimens(row.id, [specimen("img3"), specimen("new")])), 1);
  assert.equal(countSaves(file, () => db.upsertPics(row.id, { img3: pics.img3, new: "/r/Quercus_alba/pics/new.jpg" })), 1);
  for (const d of [db, await openDb(dir)]) {
    assert.deepEqual(d.getSpecimens(row.id).map(s => s.source_image).sort(), ["img3", "new"]);
    assert.deepEqual(d.getPicsMap(row.id), { img3: pics.img3, new: "/r/Quercus_alba/pics/new.jpg" });
  }
  assert.equal(countSaves(file, () => { db.upsertSpecimens(row.id, []); db.upsertPics(row.id, {}); }), 2);
  assert.deepEqual(db.getSpecimens(row.id), []);
  assert.deepEqual(db.getPicsMap(row.id), {});
}));

test("a failed upsertSpecimens or upsertPics keeps the previous rows", () => withDb(async (db, dir, file) => {
  const row = db.upsertSpecies(species("Quercus_alba"));
  db.upsertSpecimens(row.id, [specimen("a")]);
  db.upsertPics(row.id, { a: "/r/Quercus_alba/pics/a.jpg" });
  const saves = countSaves(file, () => {
    assert.throws(() => db.upsertSpecimens(row.id, [specimen("b"), null]));
    assert.throws(() => db.upsertPics(row.id, { b: "/r/Quercus_alba/pics/b.jpg", c: {} }));
  });
  assert.equal(saves, 0);
  for (const d of [db, await openDb(dir)]) {
    assert.deepEqual(d.getSpecimens(row.id).map(s => s.source_image), ["a"]);
    assert.deepEqual(d.getPicsMap(row.id), { a: "/r/Quercus_alba/pics/a.jpg" });
  }
}));

test("deleteSpeciesRows saves once and can run inside a transaction", () => withDb(async (db, dir, file) => {
  const add = name => {
    const row = db.upsertSpecies(species(name));
    db.upsertSpecimens(row.id, [specimen("a")]);
    db.upsertPics(row.id, { a: `/r/${name}/pics/a.jpg` });
    return row;
  };
  const alba = add("Quercus_alba"), rubra = add("Quercus_rubra");
  assert.equal(countSaves(file, () => db.deleteSpeciesRows(1, "Quercus_alba", "/r")), 1);
  assert.equal(countSaves(file, () => db.deleteSpeciesRows(1, "Missing", "/r")), 0);
  assert.equal(countSaves(file, () => db.transaction(() => db.deleteSpeciesRows(1, "Quercus_rubra", "/r"))), 1);
  for (const d of [db, await openDb(dir)]) {
    for (const [name, row] of [["Quercus_alba", alba], ["Quercus_rubra", rubra]]) {
      assert.equal(d.getSpeciesByName(1, name, "/r"), null);
      assert.deepEqual(d.getSpecimens(row.id), []);
      assert.deepEqual(d.getPicsMap(row.id), {});
    }
  }
}));
