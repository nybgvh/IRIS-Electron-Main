const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const db = require("./database");
const gbif = require("./gbif-service");
const imageNormalize = require("./image-normalize");

// Loads main.js with Electron stubbed out (as create-species.test.js does) to
// reach its GBIF project helpers. database.js, gbif-service.js and
// image-normalize.js are the real modules, on a temporary database.
function loadMain() {
  const context = vm.createContext({
    console: { ...console, warn() {} }, process, __dirname, module: { exports: {} }, setTimeout,
    require(name) {
      if (name === "electron") return {
        app: { getPath: () => __dirname, whenReady: () => new Promise(() => {}), on() {} },
        ipcMain: { handle() {} },
      };
      if (name === "dotenv") return { config() {} };
      if (name === "./database") return db;
      if (name === "./gbif-service") return gbif;
      if (name === "./image-normalize") return imageNormalize;
      if (name.startsWith("./")) return {};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "main.js"), "utf8"), context);
  return context;
}

const main = loadMain();
// Results made inside the vm have its own Object prototype; compare plain copies.
const plain = v => JSON.parse(JSON.stringify(v));

let userData;
const roots = [];
test.before(async () => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "iris-project-db-"));
  await db.init(userData);
});
test.after(() => {
  fs.rmSync(userData, { recursive: true, force: true });
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

const pad = (bytes, n = 32) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(Math.max(0, n - bytes.length))]);
const JPEG = pad([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG  = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const GIF  = pad([...Buffer.from("GIF89a"), 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);

const alice = { id: 21 }, bob = { id: 22 };

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-project-root-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "_gbif"));
  return root;
}

// A library row of `user` in root, as saveImport() leaves it.
let nextGbifId = 2000;
function libraryImage(user, root, bytes = JPEG, ext = ".jpg") {
  const gbifId = String(nextGbifId++);
  const filePath = path.join(root, "_gbif", `GBIF_${gbifId}${ext}`);
  if (bytes) fs.writeFileSync(filePath, bytes);
  return db.createGbifSource({
    user_id: user.id, root_dir: root, gbif_id: gbifId, file_path: filePath,
    occurrence_url: `https://gbif.org/occurrence/${gbifId}`, image_url: `https://example.org/${gbifId}.jpg`,
    citation: `Test herbarium (2026). https://gbif.org/occurrence/${gbifId}`,
    scientific_name: "Quercus alba L.", catalog_number: `NY${gbifId}`, country: "United States",
  });
}

const listTree = dir => fs.readdirSync(dir, { recursive: true }).map(String).sort();
const speciesOf = (user, root) => Object.fromEntries(gbif.list(user, root).map(r => [r.id, r.species]));

// ── delete-species ────────────────────────────────────────────────────────────

test("forgetting a species returns its images to the unlinked set and keeps the library", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root), b = libraryImage(alice, root);
  const copyA = `GBIF_${a.gbif_id}.jpg`;
  for (const name of ["Quercus_alba", "Quercus_rubra"]) {
    fs.mkdirSync(path.join(root, name, "pics"), { recursive: true });
    fs.writeFileSync(path.join(root, name, "pics", copyA), JPEG);
    db.upsertSpecies({ userId: alice.id, name, displayName: name, rootDir: root, specimenCount: 0, hasSummary: false });
    db.linkGbifToSpecies(alice.id, root, a.id, name, copyA);
  }
  assert.deepEqual(speciesOf(alice, root), { [a.id]: ["Quercus_alba", "Quercus_rubra"], [b.id]: [] });

  main.forgetSpecies(alice, root, "Quercus_alba");
  assert.equal(db.getSpeciesByName(alice.id, "Quercus_alba", root), null);
  assert.deepEqual(speciesOf(alice, root), { [a.id]: ["Quercus_rubra"], [b.id]: [] });
  main.forgetSpecies(alice, root, "Quercus_rubra");
  assert.deepEqual(speciesOf(alice, root), { [a.id]: [], [b.id]: [] });

  // The links are gone, not just hidden: a species made again under the same
  // name, even holding a file of the same name, does not claim the image.
  db.upsertSpecies({ userId: alice.id, name: "Quercus_alba", displayName: "Quercus alba", rootDir: root, specimenCount: 0, hasSummary: false });
  assert.deepEqual(speciesOf(alice, root), { [a.id]: [], [b.id]: [] });
  // The library rows and files stay.
  assert.deepEqual(fs.readFileSync(a.file_path), JPEG);
  assert.deepEqual(fs.readFileSync(b.file_path), JPEG);
  assert.equal(db.getGbifSource(alice.id, a.id).citation, a.citation);
});

test("forgetting a species leaves another user's links alone", () => {
  const root = makeRoot();
  const a = libraryImage(alice, root), c = libraryImage(bob, root);
  for (const [user, row] of [[alice, a], [bob, c]]) {
    fs.mkdirSync(path.join(root, "Quercus_alba", "pics"), { recursive: true });
    fs.writeFileSync(path.join(root, "Quercus_alba", "pics", `GBIF_${row.gbif_id}.jpg`), JPEG);
    db.upsertSpecies({ userId: user.id, name: "Quercus_alba", displayName: "Quercus alba", rootDir: root, specimenCount: 0, hasSummary: false });
    db.linkGbifToSpecies(user.id, root, row.id, "Quercus_alba", `GBIF_${row.gbif_id}.jpg`);
  }
  main.forgetSpecies(alice, root, "Quercus_alba");
  assert.deepEqual(speciesOf(alice, root), { [a.id]: [] });
  assert.deepEqual(speciesOf(bob, root), { [c.id]: ["Quercus_alba"] });
});

// ── gbif:createProject ────────────────────────────────────────────────────────

// Every file and folder under root, with the bytes of each file.
function snapshot(root) {
  const out = {};
  for (const f of listTree(root)) {
    const p = path.join(root, f);
    out[f] = fs.statSync(p).isFile() ? fs.readFileSync(p).toString("base64") : "dir";
  }
  return out;
}

// Counts the saves of the database file while fn runs.
async function countSaves(fn) {
  const file = path.join(userData, "redlist.db");
  const writeFileSync = fs.writeFileSync;
  let saves = 0;
  fs.writeFileSync = function (target, ...rest) {
    if (target === file) saves++;
    return writeFileSync.call(this, target, ...rest);
  };
  try { return { result: await fn(), saves }; } finally { fs.writeFileSync = writeFileSync; }
}

// Replaces obj[name] while fn runs.
async function withStub(obj, name, stub, fn) {
  const real = obj[name];
  obj[name] = stub(real);
  try { return await fn(); } finally { obj[name] = real; }
}

test("createProject copies the images, links the rows, clears their hidden flags and records the sources", async () => {
  const root = makeRoot(), otherRoot = makeRoot();
  const rows = Array.from({ length: 8 }, () => libraryImage(alice, root));
  const png = libraryImage(alice, root, PNG, ".png");
  const gif = libraryImage(alice, root, GIF, ".gif");
  const bobs = libraryImage(bob, root);
  const elsewhere = libraryImage(alice, otherRoot);
  gbif.setHidden(alice, root, [rows[0].id], true);
  const library = snapshot(path.join(root, "_gbif"));

  const ids = [...rows.map(r => r.id), png.id, gif.id, bobs.id, elsewhere.id];
  const { result, saves } = await countSaves(() => main.createGbifProject(alice, root, "  Quercus alba ", ids));
  assert.deepEqual(plain(result), {
    ok: true, folderName: "Quercus_alba", displayName: "Quercus alba", rootDir: root, copied: 9,
    missing: [
      { sourceId: gif.id, reason: "GIF images cannot be transcribed.", unusable: true },
      { sourceId: bobs.id, reason: "This image is not in the library of this output folder." },
      { sourceId: elsewhere.id, reason: "This image is not in the library of this output folder." },
    ],
    warnings: [],
  });
  // The species row, its pics rows, its transcription mode and the links: four
  // saves in all, not one per image. GBIF images are herbarium sheets: Gemini.
  assert.equal(saves, 4);
  assert.equal(db.getSpeciesMode(alice.id, root, "Quercus_alba"), "gemini");

  const dir = path.join(root, "Quercus_alba");
  const copies = [...rows.map(r => `GBIF_${r.gbif_id}.jpg`), `GBIF_${png.gbif_id}.png`].sort();
  assert.deepEqual(fs.readdirSync(path.join(dir, "pics")).sort(), copies);
  assert.deepEqual(fs.readFileSync(path.join(dir, "pics", `GBIF_${png.gbif_id}.png`)), PNG);
  assert.deepEqual(Object.keys(db.getPicsMap(db.getSpeciesByName(alice.id, "Quercus_alba", root).id)).sort(),
    copies.map(f => f.replace(/\.\w+$/, "")));
  // The library is unchanged; the copied rows left the selection as used, the
  // GIF as unusable, and the rows of another user or folder are untouched.
  assert.deepEqual(snapshot(path.join(root, "_gbif")), library);
  for (const r of gbif.list(alice, root)) {
    const copied = r.id !== gif.id;
    assert.deepEqual(r.species, copied ? ["Quercus_alba"] : [], `row ${r.id}`);
    assert.deepEqual([r.hidden, r.usable], [false, copied], `row ${r.id}`);
  }
  assert.deepEqual(gbif.list(bob, root).map(r => [r.species, r.hidden, r.usable]), [[[], false, true]]);
  assert.deepEqual(gbif.list(alice, otherRoot).map(r => [r.species, r.hidden, r.usable]), [[[], false, true]]);

  const sources = JSON.parse(fs.readFileSync(path.join(dir, "vv_run", "gbif_sources.json"), "utf8"));
  assert.deepEqual(Object.keys(sources).sort(), copies.map(f => f.replace(/\.\w+$/, "")));
  assert.deepEqual(sources[`GBIF_${png.gbif_id}`], {
    gbif_id: png.gbif_id, occurrence_url: png.occurrence_url, image_url: png.image_url,
    scientific_name: "Quercus alba L.", catalog_number: png.catalog_number, country: "United States",
    citation: png.citation,
  });
});

test("createProject creates nothing when no image can be used", async () => {
  const root = makeRoot();
  const gif = libraryImage(alice, root, GIF, ".gif");
  const gone = libraryImage(alice, root, null);
  const bobs = libraryImage(bob, root);
  const before = snapshot(root);
  const result = plain(await main.createGbifProject(alice, root, "Quercus alba", [gif.id, gone.id, bobs.id]));
  assert.match(result.error, /^None of the selected images can be used, so nothing was created\. GIF images cannot be transcribed\. An image file is missing/);
  assert.deepEqual(result.missing.map(m => m.sourceId), [gif.id, gone.id, bobs.id]);
  assert.deepEqual(snapshot(root), before);
  assert.equal(db.getSpeciesByName(alice.id, "Quercus_alba", root), null);
  // Another user cannot use Alice's rows either.
  const a = libraryImage(alice, root);
  assert.match(plain(await main.createGbifProject(bob, root, "Quercus alba", [a.id])).error, /not in the library of this output folder/);
  assert.equal(fs.existsSync(path.join(root, "Quercus_alba")), false);
  assert.equal(db.getSpeciesByName(bob.id, "Quercus_alba", root), null);
});

test("createProject takes a GIF saved under a .jpg name out of the selection and keeps it in the library", async () => {
  // Before the real extension was kept, a GIF download was saved as GBIF_<id>.jpg.
  const root = makeRoot();
  const old = libraryImage(alice, root, GIF, ".jpg"), jpg = libraryImage(alice, root);
  const selection = () => gbif.list(alice, root).filter(r => r.usable && !r.hidden && !r.species.length).map(r => r.id);
  assert.deepEqual(selection().sort(), [old.id, jpg.id].sort());

  const result = plain(await main.createGbifProject(alice, root, "Quercus alba", [old.id, jpg.id]));
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, [{ sourceId: old.id, reason: "GIF images cannot be transcribed.", unusable: true }]);
  assert.deepEqual(selection(), []);
  const row = gbif.list(alice, root).find(r => r.id === old.id);
  assert.deepEqual([row.usable, row.hidden, row.species, row.file_path, row.citation], [false, false, [], old.file_path, old.citation]);
  assert.deepEqual(fs.readFileSync(old.file_path), GIF);

  // It is not offered back as removed by the user (Import, Add to Library and
  // References' "Add to selection" take hidden, usable rows in no species);
  // an image the user did remove still is.
  const mine = libraryImage(alice, root);
  gbif.setHidden(alice, root, [mine.id], true);
  const offeredBack = () => gbif.list(alice, root).filter(r => r.hidden && r.file_path && r.usable && !r.species.length).map(r => r.id);
  assert.deepEqual(offeredBack(), [mine.id]);
  gbif.setHidden(alice, root, [old.id], true);
  assert.deepEqual(offeredBack(), [mine.id]);
  gbif.setHidden(alice, root, [old.id, mine.id], false);

  // When only such rows are selected, nothing is created and they still leave the selection.
  const again = libraryImage(alice, root, GIF, ".jpg");
  assert.deepEqual(selection().sort(), [mine.id, again.id].sort());
  const failed = plain(await main.createGbifProject(alice, root, "Quercus rubra", [again.id]));
  assert.match(failed.error, /^None of the selected images can be used, so nothing was created\. GIF images cannot be transcribed\./);
  assert.equal(fs.existsSync(path.join(root, "Quercus_rubra")), false);
  assert.deepEqual(selection(), [mine.id]);
  assert.deepEqual(fs.readFileSync(again.file_path), GIF);
  assert.equal(db.getGbifSource(alice.id, again.id).citation, again.citation);
  assert.equal(gbif.list(alice, root).find(r => r.id === again.id).usable, false);
});

test("createProject checks the folder, the name and the ids before creating anything", async () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  fs.mkdirSync(path.join(root, "Quercus_rubra", "pics"), { recursive: true });
  fs.writeFileSync(path.join(root, "Quercus_rubra", "pics", "own.jpg"), "the user's image");
  db.upsertSpecies({ userId: alice.id, name: "Quercus_rubra", displayName: "Quercus rubra", rootDir: root, specimenCount: 1, hasSummary: false });
  const before = snapshot(root);

  for (const bad of ["", "relative/IRIS", null, 42]) {
    assert.match(plain(await main.createGbifProject(alice, bad, "Quercus alba", [a.id])).error, /No output folder is open/);
  }
  assert.match(plain(await main.createGbifProject(alice, root, " ", [a.id])).error, /Please enter a species name/);
  // The name is checked before the ids and files.
  assert.match(plain(await main.createGbifProject(alice, root, " ", [])).error, /Please enter a species name/);
  assert.match(plain(await main.createGbifProject(alice, root, "../x", [a.id])).error, /cannot contain/);
  assert.match(plain(await main.createGbifProject(alice, root, "_gbif", [a.id])).error, /cannot start with/);
  const clash = plain(await main.createGbifProject(alice, root, "quercus RUBRA", [a.id])).error;
  assert.equal(clash, 'A species named "quercus RUBRA" already exists. Choose a different name; images from the GBIF selection go into a new species.');
  assert.doesNotMatch(clash, /delete/i);
  for (const ids of [[], "1", [String(a.id)], [1.5]]) {
    await assert.rejects(main.createGbifProject(alice, root, "Quercus alba", ids),
      /No library images were selected|Invalid library image id/);
  }
  assert.deepEqual(snapshot(root), before);
  assert.deepEqual(gbif.list(alice, root).map(r => r.species), [[]]);
});

test("createProject removes the new species again when no file could be copied", async () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  const before = snapshot(root);
  const result = await withStub(gbif, "copyIntoSpecies", () => async (_u, _r, ids) =>
    ({ copied: [], missing: ids.map(sourceId => ({ sourceId, reason: "An image file is missing from the library folder." })) }),
    () => main.createGbifProject(alice, root, "Quercus alba", [a.id]));
  assert.equal(plain(result).error, "None of the selected images could be copied, so nothing was created. An image file is missing from the library folder.");
  assert.deepEqual(snapshot(root), before);
  assert.equal(db.getSpeciesByName(alice.id, "Quercus_alba", root), null);
  assert.deepEqual(gbif.list(alice, root).map(r => r.species), [[]]);
  // The name is free again.
  assert.equal(plain(await main.createGbifProject(alice, root, "Quercus alba", [a.id])).ok, true);
});

test("createProject removes the new species again when a copy fails halfway", async () => {
  const root = makeRoot();
  const a = libraryImage(alice, root), b = libraryImage(alice, root, PNG, ".png");
  const before = snapshot(root);
  const result = await withStub(fs, "copyFileSync", real => function (src, dest, mode) {
    if (src === b.file_path) { fs.writeFileSync(dest, "half"); throw Object.assign(new Error("ENOSPC: disk full"), { code: "ENOSPC" }); }
    return real.call(this, src, dest, mode);
  }, () => main.createGbifProject(alice, root, "Quercus alba", [a.id, b.id]));
  assert.match(plain(result).error, /disk full/);
  assert.deepEqual(snapshot(root), before);
  assert.equal(db.getSpeciesByName(alice.id, "Quercus_alba", root), null);
});

test("createProject links all copied rows or none, and keeps the project either way", async () => {
  const root = makeRoot();
  const rows = [libraryImage(alice, root), libraryImage(alice, root), libraryImage(alice, root)];
  gbif.setHidden(alice, root, [rows[2].id], true);
  let calls = 0;
  const result = plain(await withStub(db, "linkGbifToSpecies", real => (...args) => {
    if (++calls === 2) throw new Error("database is locked");
    return real(...args);
  }, () => main.createGbifProject(alice, root, "Quercus alba", rows.map(r => r.id))));
  assert.equal(result.ok, true);
  assert.equal(result.copied, 3);
  assert.deepEqual(result.warnings, ["The images were copied, but they could not be marked as used, so they still show in the selection (database is locked)."]);
  // The transaction was rolled back as a whole: no link, the hidden flag unchanged.
  assert.deepEqual(gbif.list(alice, root).map(r => [r.species, r.hidden]).sort(),
    [[[], false], [[], false], [[], true]]);
  assert.equal(fs.readdirSync(path.join(root, "Quercus_alba", "pics")).length, 3);
  assert.ok(db.getSpeciesByName(alice.id, "Quercus_alba", root));
});

test("a sources file that cannot be written is a warning, not a failure", async () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  const result = plain(await withStub(gbif, "writeSpeciesSources", () => () => { throw new Error("EACCES: permission denied"); },
    () => main.createGbifProject(alice, root, "Quercus alba", [a.id])));
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, ["The list of image sources (vv_run/gbif_sources.json) could not be written (EACCES: permission denied)."]);
  assert.deepEqual(gbif.list(alice, root).map(r => r.species), [["Quercus_alba"]]);
  assert.deepEqual(fs.readdirSync(path.join(root, "Quercus_alba", "pics")), [`GBIF_${a.gbif_id}.jpg`]);
});

test("an image can be in two projects, and deleting one returns it only to that one's set", async () => {
  const root = makeRoot();
  const a = libraryImage(alice, root);
  assert.equal(plain(await main.createGbifProject(alice, root, "Quercus alba", [a.id])).ok, true);
  assert.equal(plain(await main.createGbifProject(alice, root, "Quercus rubra", [a.id])).ok, true);
  assert.deepEqual(gbif.list(alice, root)[0].species, ["Quercus_alba", "Quercus_rubra"]);
  fs.rmSync(path.join(root, "Quercus_alba"), { recursive: true });
  main.forgetSpecies(alice, root, "Quercus_alba");
  assert.deepEqual(gbif.list(alice, root)[0].species, ["Quercus_rubra"]);
  fs.rmSync(path.join(root, "Quercus_rubra"), { recursive: true });
  main.forgetSpecies(alice, root, "Quercus_rubra");
  assert.deepEqual(gbif.list(alice, root)[0].species, []);
  assert.deepEqual(fs.readFileSync(a.file_path), JPEG);
});
