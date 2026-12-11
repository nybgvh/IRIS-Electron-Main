const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

// An in-memory stand-in for the species rows of database.js.
const fakeDb = {
  rows: [], nextId: 1, failPics: false,
  reset() { this.rows = []; this.failPics = false; },
  find(userId, name, rootDir) {
    return this.rows.find(r => r.user_id === userId && r.name === name && r.root_dir === rootDir);
  },
  getAllSpecies(userId, rootDir) { return this.rows.filter(r => r.user_id === userId && r.root_dir === rootDir); },
  upsertSpecies({ userId, name, displayName, rootDir }) {
    let row = this.find(userId, name, rootDir);
    if (!row) this.rows.push(row = { id: this.nextId++, user_id: userId, name, root_dir: rootDir });
    row.display_name = displayName;
    return row;
  },
  upsertPics(speciesId, picsMap) {
    if (this.failPics) throw new Error("Database write failed.");
    this.rows.find(r => r.id === speciesId).pics = picsMap;
  },
  deleteSpeciesRows(userId, name, rootDir) {
    this.rows = this.rows.filter(r => r !== this.find(userId, name, rootDir));
  },
};

// Loads main.js with Electron stubbed out (as delete-species.test.js does) to
// reach its create-species helpers. `fsModule` replaces "fs" in main.js.
function loadMain(fsModule = fs) {
  const context = vm.createContext({
    console: { ...console, warn() {} }, process, __dirname, module: { exports: {} },
    require(name) {
      if (name === "electron") return {
        app: { getPath: () => __dirname, whenReady: () => new Promise(() => {}), on() {} },
        ipcMain: { handle() {} },
      };
      if (name === "dotenv") return { config() {} };
      if (name === "fs") return fsModule;
      if (name === "./database") return fakeDb;
      if (name === "./image-normalize") return { preferForDisplay: current => !current };
      if (name.startsWith("./")) return {};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "main.js"), "utf8"), context);
  return context;
}

const { speciesFolderName, createSpeciesFolder } = loadMain();
const user = { id: 7 };

function makeDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "iris-create-"));
  const root = path.join(base, "IRIS");
  const src  = path.join(base, "originals");
  fs.mkdirSync(path.join(root, "Quercus_alba", "pics"), { recursive: true });
  fs.writeFileSync(path.join(root, "Quercus_alba", "pics", "q.jpg"), "existing");
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, "a.jpg"), "image a");
  fs.writeFileSync(path.join(src, "b.jpg"), "image b");
  fakeDb.reset();
  return { base, root, src, images: [path.join(src, "a.jpg"), path.join(src, "b.jpg")] };
}

const copyAll = paths => async picsDir => {
  for (const p of paths) fs.copyFileSync(p, path.join(picsDir, path.basename(p)));
};

function assertOriginalsKept({ src }) {
  assert.deepEqual(fs.readdirSync(src).sort(), ["a.jpg", "b.jpg"]);
  assert.equal(fs.readFileSync(path.join(src, "a.jpg"), "utf8"), "image a");
}

function assertExistingKept({ root }) {
  assert.equal(fs.readFileSync(path.join(root, "Quercus_alba", "pics", "q.jpg"), "utf8"), "existing");
}

test("speciesFolderName derives folder names as before", () => {
  const cases = {
    "Carissa spinarum": "Carissa_spinarum",
    "  Quercus   alba  ": "Quercus_alba",
    "Quercus alba ": "Quercus_alba",
    "Quercus\talba": "Quercus_alba",
    "Quercus × bebbiana": "Quercus_×_bebbiana",
    "Carissa sp. nov": "Carissa_sp._nov",
    "Abies-alba": "Abies-alba",
    "Console": "Console",
    "Con alba": "Con_alba",
    "nul x": "nul_x",
    "COM10": "COM10",
    "LPT": "LPT",
    "a_": "a_",
  };
  for (const [name, folderName] of Object.entries(cases)) {
    assert.deepEqual({ ...speciesFolderName(name) }, { folderName }, JSON.stringify(name));
  }
});

test("speciesFolderName refuses names that cannot be a species folder", () => {
  const cases = {
    empty:    ["", "   ", "\t", null, undefined, 42, ["Quercus"]],
    chars:    ["a/b", "../x", "a\\b", "..\\x", "C:", "C:\\x", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b",
               "a\u0000b", "a\u0001", "a\u001fb", "a\u007fb", "a\u009fb", "/etc", "\\\\server\\share"],
    leading:  [".", "..", "...", ".hidden", "_gbif", "_", ". x", "_Quercus alba"],
    trailing: ["Carissa sp.", "x.", "x..", "Quercus alba ."],
    reserved: ["CON", "con", "Prn", "AUX", "nul", "NUL.txt", "con.tar.gz", "COM1", "com9", "COM0", "COM¹",
               "LPT1", "lpt9.foo", "LPT³"],
  };
  const messages = {
    empty: /enter a species name/, chars: /cannot contain/, leading: /cannot start with/,
    trailing: /cannot end with/, reserved: /reserved name on Windows/,
  };
  for (const [kind, names] of Object.entries(cases)) {
    for (const name of names) {
      const result = speciesFolderName(name);
      assert.equal(result.folderName, undefined, JSON.stringify(name));
      assert.match(result.error, messages[kind], JSON.stringify(name));
    }
  }
});

test("createSpeciesFolder creates the species as before", async () => {
  const dirs = makeDirs();
  try {
    const result = await createSpeciesFolder(user, dirs.root, "  Quercus rubra ", copyAll(dirs.images));
    const speciesDir = path.join(dirs.root, "Quercus_rubra");
    assert.deepEqual({ ...result }, { ok: true, folderName: "Quercus_rubra", speciesDir, rootDir: dirs.root });
    assert.deepEqual(fs.readdirSync(speciesDir), ["pics"]);
    assert.deepEqual(fs.readdirSync(path.join(speciesDir, "pics")).sort(), ["a.jpg", "b.jpg"]);
    assert.equal(fakeDb.rows.length, 1);
    const row = fakeDb.rows[0];
    assert.deepEqual([row.user_id, row.name, row.display_name, row.root_dir], [7, "Quercus_rubra", "Quercus rubra", dirs.root]);
    assert.deepEqual(Object.keys(row.pics).sort(), ["a", "b"]);
    assertOriginalsKept(dirs);
    assertExistingKept(dirs);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("createSpeciesFolder creates a missing output root, as before", async () => {
  const dirs = makeDirs();
  try {
    const root = path.join(dirs.base, "new", "root");
    const result = await createSpeciesFolder(user, root, "Quercus rubra", copyAll(dirs.images));
    assert.equal(result.ok, true);
    assert.deepEqual(fs.readdirSync(path.join(root, "Quercus_rubra", "pics")).sort(), ["a.jpg", "b.jpg"]);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("a failed copy leaves no folder and no row, and the name stays usable", async () => {
  const dirs = makeDirs();
  try {
    const before = fs.readdirSync(dirs.root).sort();
    const result = await createSpeciesFolder(user, dirs.root, "Quercus rubra",
      copyAll([...dirs.images, path.join(dirs.src, "missing.jpg")]));
    assert.match(result.error, /ENOENT/);
    assert.deepEqual(fs.readdirSync(dirs.root).sort(), before);
    assert.deepEqual(fakeDb.rows, []);
    assertOriginalsKept(dirs);
    assertExistingKept(dirs);

    const again = await createSpeciesFolder(user, dirs.root, "Quercus rubra", copyAll(dirs.images));
    assert.equal(again.ok, true);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("a failed copy whose folder cannot be removed names that folder", async () => {
  const stuck = loadMain({ ...fs, renameSync() { throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" }); } });
  const dirs = makeDirs();
  try {
    const result = await stuck.createSpeciesFolder(user, dirs.root, "Quercus rubra",
      copyAll([...dirs.images, path.join(dirs.src, "missing.jpg")]));
    const speciesDir = path.join(dirs.root, "Quercus_rubra");
    assert.match(result.error, /^ENOENT.* — a partial folder was left at /);
    assert.ok(result.error.includes(speciesDir));
    assert.deepEqual(fs.readdirSync(dirs.root).sort(), ["Quercus_alba", "Quercus_rubra"]);
    assert.deepEqual(fakeDb.rows, []);
    assertOriginalsKept(dirs);
    assertExistingKept(dirs);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("a failed copy that is renamed but not removed frees the name and is reported", async () => {
  const rmFails = loadMain({ ...fs, rmSync(p, opts) {
    if (path.basename(p).startsWith(".deleting-")) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    return fs.rmSync(p, opts);
  } });
  const dirs = makeDirs();
  try {
    const result = await rmFails.createSpeciesFolder(user, dirs.root, "Quercus rubra",
      copyAll([...dirs.images, path.join(dirs.src, "missing.jpg")]));
    assert.match(result.error, /^ENOENT.* — some copied files could not be removed\. .*Go to Folder \(Cmd\+Shift\+G\).*:\n.*\.deleting-\d+-Quercus_rubra$/);
    assert.deepEqual(fs.readdirSync(dirs.root).filter(n => !n.startsWith(".")), ["Quercus_alba"]);
    assert.deepEqual(fakeDb.rows, []);
    assertOriginalsKept(dirs);

    const again = await rmFails.createSpeciesFolder(user, dirs.root, "Quercus rubra", copyAll(dirs.images));
    assert.equal(again.ok, true);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("a failed DB write removes the new folder and its row", async () => {
  const dirs = makeDirs();
  try {
    fakeDb.failPics = true;
    const result = await createSpeciesFolder(user, dirs.root, "Quercus rubra", copyAll(dirs.images));
    assert.deepEqual({ ...result }, { error: "Database write failed." });
    assert.deepEqual(fs.readdirSync(dirs.root), ["Quercus_alba"]);
    assert.deepEqual(fakeDb.rows, []);
    assertOriginalsKept(dirs);
    assertExistingKept(dirs);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("existing species and folders are refused in any letter case and left alone", async () => {
  const dirs = makeDirs();
  try {
    fakeDb.upsertSpecies({ userId: 7, name: "Carissa_spinarum", displayName: "Carissa spinarum", rootDir: dirs.root });
    let called = false;
    const addFiles = async () => { called = true; };
    for (const name of ["Quercus alba", "quercus alba", "QUERCUS_ALBA", "carissa spinarum", "Carissa spinarum"]) {
      const result = await createSpeciesFolder(user, dirs.root, name, addFiles);
      assert.match(result.error, /already exists/, name);
    }
    assert.equal(called, false);
    assert.deepEqual(fs.readdirSync(dirs.root), ["Quercus_alba"]);
    assert.equal(fakeDb.rows.length, 1);
    assertExistingKept(dirs);

    // Another user's row or another root does not block the name.
    const other = await createSpeciesFolder({ id: 8 }, dirs.root, "Carissa spinarum", copyAll(dirs.images));
    assert.equal(other.ok, true);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("a folder that is on disk but not in the list is named as such", async () => {
  const dirs = makeDirs();
  try {
    fakeDb.upsertSpecies({ userId: 7, name: "Carissa_spinarum", displayName: "Carissa spinarum", rootDir: dirs.root });
    const unlisted = await createSpeciesFolder(user, dirs.root, "quercus alba", copyAll(dirs.images));
    assert.equal(unlisted.error, 'A folder named "Quercus_alba" already exists in the output folder, but it is not in your species list. Choose a different name, or move that folder out of the output folder first.');
    const listed = await createSpeciesFolder(user, dirs.root, "Carissa spinarum", copyAll(dirs.images));
    assert.match(listed.error, /^"Carissa spinarum" already exists\. Please delete it first/);
    assertExistingKept(dirs);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("a folder in another letter case is refused on case-sensitive file systems too", async () => {
  // Make existsSync case-sensitive, as on Linux, and record folder creation.
  const made = [];
  const linuxFs = {
    ...fs,
    existsSync: p => { try { return fs.readdirSync(path.dirname(p)).includes(path.basename(p)); } catch (_) { return false; } },
    mkdirSync: (p, ...rest) => { made.push(p); return fs.mkdirSync(p, ...rest); },
  };
  const linux = loadMain(linuxFs);
  const dirs = makeDirs();
  try {
    for (const name of ["quercus alba", "QUERCUS ALBA", "Quercus Alba"]) {
      const result = await linux.createSpeciesFolder(user, dirs.root, name, copyAll(dirs.images));
      assert.match(result.error, /already exists/, name);
    }
    assert.deepEqual(made, []);
    assertExistingKept(dirs);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test("an invalid name creates nothing", async () => {
  const dirs = makeDirs();
  try {
    const before = fs.readdirSync(dirs.base).sort();
    for (const name of ["../escaped", "..", ".", "_gbif", "a/b", "CON", "Carissa sp."]) {
      const result = await createSpeciesFolder(user, dirs.root, name, copyAll(dirs.images));
      assert.ok(result.error, name);
    }
    assert.deepEqual(fs.readdirSync(dirs.base).sort(), before);
    assert.deepEqual(fs.readdirSync(dirs.root), ["Quercus_alba"]);
    assert.deepEqual(fakeDb.rows, []);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});
