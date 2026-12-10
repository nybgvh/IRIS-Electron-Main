const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

// Loads main.js with Electron stubbed out (as redlist-prompt.test.js does) to
// reach its delete-species helpers. `fsModule` replaces "fs" in main.js.
function loadMain(fsModule = fs) {
  const context = vm.createContext({
    console: { ...console, warn() {} }, process, __dirname, module: { exports: {} }, setTimeout,
    require(name) {
      if (name === "electron") return {
        app: { getPath: () => __dirname, whenReady: () => new Promise(() => {}), on() {} },
        ipcMain: { handle() {} },
      };
      if (name === "dotenv") return { config() {} };
      if (name === "fs") return fsModule;
      if (name.startsWith("./")) return {};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "main.js"), "utf8"), context);
  return context;
}

const { speciesDirIn, removeSpeciesFolder } = loadMain();
// Read-only folders do not stop root, and Windows ignores the mode bits.
const canLock = process.platform !== "win32" && process.getuid() !== 0;

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-delete-"));
  fs.mkdirSync(path.join(root, "Quercus_alba", "pics"), { recursive: true });
  fs.writeFileSync(path.join(root, "Quercus_alba", "pics", "a.jpg"), "image");
  fs.writeFileSync(path.join(root, "Quercus_alba", "a.json"), "{}");
  fs.mkdirSync(path.join(root, "Quercus_rubra", "pics"), { recursive: true });
  fs.writeFileSync(path.join(root, "Quercus_rubra", "pics", "b.jpg"), "image");
  return root;
}

test("speciesDirIn accepts only a direct child of the root (POSIX)", () => {
  const p = path.posix;
  assert.equal(speciesDirIn("/data/IRIS", "Quercus_alba", p), "/data/IRIS/Quercus_alba");
  assert.equal(speciesDirIn("/data/IRIS/", "Quercus alba", p), "/data/IRIS/Quercus alba");
  assert.equal(speciesDirIn("/data/IRIS", "a\\b", p), "/data/IRIS/a\\b"); // a legal POSIX name
  for (const name of ["", ".", "..", "../IRIS", "../other", "a/b", "a/", "/data/IRIS/x", "/etc", "./x"]) {
    assert.equal(speciesDirIn("/data/IRIS", name, p), null, JSON.stringify(name));
  }
  assert.equal(speciesDirIn("/", ".", p), null);
  assert.equal(speciesDirIn("", "Quercus_alba", p), null);
  assert.equal(speciesDirIn(null, "Quercus_alba", p), null);
  assert.equal(speciesDirIn("/data/IRIS", undefined, p), null);
  assert.equal(speciesDirIn("/data/IRIS", ["Quercus_alba"], p), null);
});

test("speciesDirIn accepts only a direct child of the root (Windows)", () => {
  const p = path.win32;
  assert.equal(speciesDirIn("C:\\IRIS", "Quercus_alba", p), "C:\\IRIS\\Quercus_alba");
  assert.equal(speciesDirIn("C:\\IRIS\\", "Quercus_alba", p), "C:\\IRIS\\Quercus_alba");
  assert.equal(speciesDirIn("\\\\server\\share\\IRIS", "Quercus_alba", p), "\\\\server\\share\\IRIS\\Quercus_alba");
  for (const name of ["", ".", "..", "..\\other", "a\\b", "a/b", "C:", "C:foo", "C:\\IRIS\\x", "D:\\x",
                      "\\\\server\\share", "\\x", "foo:bar", "foo::$DATA"]) {
    assert.equal(speciesDirIn("C:\\IRIS", name, p), null, JSON.stringify(name));
  }
});

test("removeSpeciesFolder deletes only the species folder", async () => {
  const root = makeRoot();
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "iris-outside-"));
    fs.writeFileSync(path.join(outside, "keep.jpg"), "image");
    fs.symlinkSync(outside, path.join(root, "Quercus_alba", "linked"), "junction");
    try {
      assert.deepEqual({ ...await removeSpeciesFolder(path.join(root, "Quercus_alba")) }, { ok: true });
      assert.deepEqual(fs.readdirSync(root), ["Quercus_rubra"]);
      assert.equal(fs.readFileSync(path.join(root, "Quercus_rubra", "pics", "b.jpg"), "utf8"), "image");
      assert.equal(fs.readFileSync(path.join(outside, "keep.jpg"), "utf8"), "image");
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("removeSpeciesFolder succeeds when the folder is already gone", async () => {
  const root = makeRoot();
  try {
    assert.deepEqual({ ...await removeSpeciesFolder(path.join(root, "Missing")) }, { ok: true });
    assert.deepEqual(fs.readdirSync(root).sort(), ["Quercus_alba", "Quercus_rubra"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("removeSpeciesFolder changes nothing when the folder cannot be renamed", { skip: !canLock }, async () => {
  const root = makeRoot();
  fs.chmodSync(root, 0o555);
  try {
    const result = await removeSpeciesFolder(path.join(root, "Quercus_alba"), { delayMs: 0 });
    assert.match(result.error, /^Something is using the species' files\. .*\(EACCES: /);
    assert.deepEqual(fs.readdirSync(root).sort(), ["Quercus_alba", "Quercus_rubra"]);
    assert.equal(fs.readFileSync(path.join(root, "Quercus_alba", "pics", "a.jpg"), "utf8"), "image");
    assert.equal(fs.readFileSync(path.join(root, "Quercus_alba", "a.json"), "utf8"), "{}");
  } finally {
    fs.chmodSync(root, 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("removeSpeciesFolder deletes a folder whose name is near the 255-byte limit", async () => {
  const root = makeRoot();
  try {
    for (const name of ["Quercus_" + "a".repeat(240), "Quercus_" + "é".repeat(120)]) {
      fs.mkdirSync(path.join(root, name, "pics"), { recursive: true });
      assert.deepEqual({ ...await removeSpeciesFolder(path.join(root, name)) }, { ok: true }, name);
    }
    assert.deepEqual(fs.readdirSync(root).sort(), ["Quercus_alba", "Quercus_rubra"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("removeSpeciesFolder retries a folder that is locked for a moment", async () => {
  const root = makeRoot();
  let renames = 0;
  const { removeSpeciesFolder: remove } = loadMain({ ...fs, renameSync(from, to) {
    if (++renames < 3) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    return fs.renameSync(from, to);
  } });
  try {
    assert.deepEqual({ ...await remove(path.join(root, "Quercus_alba"), { delayMs: 1 }) }, { ok: true });
    assert.equal(renames, 3);
    assert.deepEqual(fs.readdirSync(root), ["Quercus_rubra"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("removeSpeciesFolder gives up on a lock after the last attempt and changes nothing", async () => {
  const root = makeRoot();
  let renames = 0;
  const { removeSpeciesFolder: remove } = loadMain({ ...fs, renameSync() {
    renames++;
    throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
  } });
  try {
    const result = await remove(path.join(root, "Quercus_alba"), { attempts: 4, delayMs: 0 });
    assert.match(result.error, /\(EBUSY: /);
    assert.equal(renames, 4);
    assert.deepEqual(fs.readdirSync(root).sort(), ["Quercus_alba", "Quercus_rubra"]);
    assert.equal(fs.readFileSync(path.join(root, "Quercus_alba", "pics", "a.jpg"), "utf8"), "image");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("removeSpeciesFolder leaves only a hidden folder when removal fails after the rename", { skip: !canLock }, async () => {
  const root = makeRoot();
  const pics = path.join(root, "Quercus_alba", "pics");
  fs.chmodSync(pics, 0o555);
  let leftover;
  try {
    const result = await removeSpeciesFolder(path.join(root, "Quercus_alba"));
    leftover = result.leftover;
    assert.equal(result.ok, true);
    assert.equal(path.dirname(leftover), root);
    assert.match(path.basename(leftover), /^\.deleting-\d+-Quercus_alba$/);
    assert.deepEqual(fs.readdirSync(root).filter(n => !n.startsWith(".")), ["Quercus_rubra"]);
  } finally {
    if (leftover) fs.chmodSync(path.join(leftover, "pics"), 0o755);
    else fs.chmodSync(pics, 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("deleteSpeciesRows removes the species with its specimens and pics rows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-delete-db-"));
  try {
    const db = require("./database");
    await db.init(dir);
    const fields = ["scientific_name", "country", "state_province", "locality", "habitat", "specimen_description",
      "min_elevation", "max_elevation", "collection_date", "decimal_latitude", "decimal_longitude",
      "gps_confidence", "additional_text", "ocr_text"];
    const specimen = { source_image: "a", filename: "a.json", ...Object.fromEntries(fields.map(f => [f, null])) };
    const add = name => {
      const row = db.upsertSpecies({ userId: 1, name, displayName: name, rootDir: "/r", specimenCount: 1, hasSummary: false });
      db.upsertSpecimens(row.id, [specimen]);
      db.upsertPics(row.id, { a: `/r/${name}/pics/a.jpg` });
      return row;
    };
    const alba = add("Quercus_alba"), rubra = add("Quercus_rubra");
    db.deleteSpeciesRows(1, "Quercus_alba", "/r");
    db.deleteSpeciesRows(1, "Missing", "/r");
    assert.equal(db.getSpeciesByName(1, "Quercus_alba", "/r"), null);
    assert.deepEqual(db.getSpecimens(alba.id), []);
    assert.deepEqual(db.getPicsMap(alba.id), {});
    assert.equal(db.getSpecimens(rubra.id).length, 1);
    assert.deepEqual(db.getPicsMap(rubra.id), { a: "/r/Quercus_rubra/pics/a.jpg" });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
