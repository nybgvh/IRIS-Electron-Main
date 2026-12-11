const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const db = require("./database");
const imageNormalize = require("./image-normalize");

let userData;
const roots = [];
const handlers = {};
let main;

// Loads main.js with Electron stubbed out (as ocr-run.test.js does), its IPC
// handlers captured. database.js and image-normalize.js are the real modules,
// on a temporary database; settings.json lives in the temporary userData.
function loadMain() {
  const context = vm.createContext({
    console: { ...console, warn() {} }, process, __dirname, module: { exports: {} }, setTimeout,
    require(name) {
      if (name === "electron") return {
        app: { getPath: () => userData, whenReady: () => new Promise(() => {}), on() {} },
        ipcMain: { handle(channel, fn) { handlers[channel] = fn; } },
      };
      if (name === "dotenv") return { config() {} };
      if (name === "./database") return db;
      if (name === "./image-normalize") return imageNormalize;
      if (name.startsWith("./")) return {};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "main.js"), "utf8"), context);
  context.fakeWindow = { isDestroyed: () => false, webContents: { mainFrame: {}, send() {} } };
  vm.runInContext("mainWindow = fakeWindow;", context);
  return context;
}

test.before(async () => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "iris-options-db-"));
  await db.init(userData);
  main = loadMain();
});
test.after(() => {
  fs.rmSync(userData, { recursive: true, force: true });
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

const alice = { id: 31 }, bob = { id: 32 };
const signIn = user => vm.runInContext(`currentUser = { id: ${user.id}, emailVerified: true };`, main);
const appEvent = () => ({ sender: main.fakeWindow.webContents, senderFrame: main.fakeWindow.webContents.mainFrame });
const invoke = (channel, ...args) => handlers[channel](appEvent(), ...args);
const plain = v => JSON.parse(JSON.stringify(v));

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-options-root-"));
  roots.push(root);
  return root;
}
const addSpecies = (user, root, name) =>
  db.upsertSpecies({ userId: user.id, name, displayName: name.replace(/_/g, " "), rootDir: root, specimenCount: 0, hasSummary: false });

// ── database.js ───────────────────────────────────────────────────────────────

test("a database made before species_options opens and gains it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-options-old-"));
  const key = require.resolve("./database");
  const shared = require.cache[key];
  try {
    const SQL = await require("sql.js")();
    const made = new SQL.Database(fs.readFileSync(path.join(userData, "redlist.db")));
    made.run("DROP TABLE species_options;");
    fs.writeFileSync(path.join(dir, "redlist.db"), Buffer.from(made.export()));

    delete require.cache[key];
    const fresh = require("./database");
    await fresh.init(dir);
    fresh.upsertSpecies({ userId: 1, name: "Quercus_alba", displayName: "Quercus alba", rootDir: "/r", specimenCount: 0, hasSummary: false });
    assert.equal(fresh.getSpeciesMode(1, "/r", "Quercus_alba"), null);
    fresh.setSpeciesMode(1, "/r", "Quercus_alba", "ocr");
    assert.equal(fresh.getSpeciesMode(1, "/r", "Quercus_alba"), "ocr");
  } finally {
    require.cache[key] = shared;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the mode is stored per user, folder and species, and only for the user's own species", () => {
  const root = makeRoot(), otherRoot = makeRoot();
  addSpecies(alice, root, "Carissa_spinarum");
  addSpecies(bob, root, "Carissa_spinarum");
  addSpecies(alice, otherRoot, "Carissa_spinarum");

  db.setSpeciesMode(alice.id, root, "Carissa_spinarum", "ocr");
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), "ocr");
  // Another account on the same folder, and the same name in another folder.
  assert.equal(db.getSpeciesMode(bob.id, root, "Carissa_spinarum"), null);
  assert.equal(db.getSpeciesMode(alice.id, otherRoot, "Carissa_spinarum"), null);

  db.setSpeciesMode(alice.id, root, "Carissa_spinarum", "gemini");
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), "gemini");

  // No row for a species this user does not have in that folder.
  db.setSpeciesMode(bob.id, otherRoot, "Carissa_spinarum", "ocr");
  db.setSpeciesMode(alice.id, root, "Quercus_alba", "ocr");
  assert.equal(db.getSpeciesMode(bob.id, otherRoot, "Carissa_spinarum"), null);
  assert.equal(db.getSpeciesMode(alice.id, root, "Quercus_alba"), null);
});

test("deleting a species removes its stored mode and no other", () => {
  const root = makeRoot();
  for (const [user, name] of [[alice, "Carissa_spinarum"], [alice, "Quercus_alba"], [bob, "Carissa_spinarum"]]) {
    addSpecies(user, root, name);
    db.setSpeciesMode(user.id, root, name, "ocr");
  }
  db.deleteSpeciesOptions(alice.id, root, "Quercus_alba");
  assert.equal(db.getSpeciesMode(alice.id, root, "Quercus_alba"), null);
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), "ocr");

  // delete-species forgets the species with its stored mode.
  main.forgetSpecies(alice, root, "Carissa_spinarum");
  assert.equal(db.getSpeciesByName(alice.id, "Carissa_spinarum", root), null);
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), null);
  assert.equal(db.getSpeciesMode(bob.id, root, "Carissa_spinarum"), "ocr");
  // A species made again under that name starts without a stored mode.
  addSpecies(alice, root, "Carissa_spinarum");
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), null);
});

// ── main.js ───────────────────────────────────────────────────────────────────

test("the mode is the one asked for, else the stored one, else the recorded engine's, else Gemini", () => {
  const { resolveTranscribeMode } = main;
  const never = () => { throw new Error("the recorded engine is not needed"); };
  const tesseract = () => "tesseract.js 7.0.0 (eng, LSTM)";
  assert.equal(resolveTranscribeMode("ocr", "gemini", never), "ocr");
  assert.equal(resolveTranscribeMode("gemini", "ocr", never), "gemini");
  assert.equal(resolveTranscribeMode(undefined, "ocr", never), "ocr");
  assert.equal(resolveTranscribeMode(undefined, "gemini", never), "gemini");
  assert.equal(resolveTranscribeMode(undefined, null, tesseract), "ocr");
  assert.equal(resolveTranscribeMode(undefined, null, () => "Tesseract 5"), "ocr");
  assert.equal(resolveTranscribeMode(undefined, null, () => "gemini-3.1-pro-preview"), "gemini");
  assert.equal(resolveTranscribeMode(undefined, null, () => null), "gemini");
  // Anything that is not a mode is passed over.
  assert.equal(resolveTranscribeMode("OCR", "pdf", tesseract), "ocr");
  assert.equal(resolveTranscribeMode(null, undefined, () => 42), "gemini");
});

test("the recorded engine is the one of the newest result", () => {
  const dir = path.join(makeRoot(), "Carissa_spinarum");
  fs.mkdirSync(path.join(dir, "pics"), { recursive: true });
  assert.equal(main.newestResultEngine(dir), null);
  assert.equal(main.newestResultEngine(path.join(dir, "missing")), null);

  const write = (file, data, seconds) => {
    fs.writeFileSync(path.join(dir, file), typeof data === "string" ? data : JSON.stringify(data));
    fs.utimesSync(path.join(dir, file), seconds, seconds);
  };
  write("a.json", { filename: "a.jpg", formatted_json: {}, ocr: "label" }, 1_700_000_000);
  assert.equal(main.newestResultEngine(dir), null);
  write("b.json", { filename: "b.jpg", transcription_engine: "tesseract.js 7.0.0 (eng, LSTM)", ocr: "text" }, 1_700_000_100);
  assert.equal(main.newestResultEngine(dir), "tesseract.js 7.0.0 (eng, LSTM)");
  // The summary and files in subfolders are not results.
  write("red_list_summary_rd.json", { transcription_engine: "other" }, 1_700_000_900);
  write(path.join("pics", "c.json"), { transcription_engine: "other" }, 1_700_000_900);
  assert.equal(main.newestResultEngine(dir), "tesseract.js 7.0.0 (eng, LSTM)");
  // An unreadable newest result names no engine.
  write("d.json", "{ not json", 1_700_000_200);
  assert.equal(main.newestResultEngine(dir), null);
});

test("create-species stores the mode asked for, Gemini by default, and refuses an unknown mode", async () => {
  const root = makeRoot();
  const src = path.join(makeRoot(), "page.jpg");
  fs.writeFileSync(src, "image");
  fs.writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ outputRoot: root }));
  signIn(alice);

  assert.deepEqual(plain(await invoke("create-species", "Carissa spinarum", [src], { mode: "ocr" })),
    { ok: true, folderName: "Carissa_spinarum", speciesDir: path.join(root, "Carissa_spinarum"), rootDir: root });
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), "ocr");
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "ocr");

  for (const [i, opts] of [undefined, {}, { mode: "gemini" }].entries()) {
    const res = await invoke("create-species", `Quercus alba ${i}`, [src], opts);
    assert.equal(res.ok, true, JSON.stringify(opts));
    assert.equal(db.getSpeciesMode(alice.id, root, res.folderName), "gemini");
  }

  const before = fs.readdirSync(root).sort();
  for (const bad of [{ mode: "tesseract" }, "ocr"]) {
    assert.deepEqual(plain(await invoke("create-species", "Ficus carica", [src], bad)), { error: "Unknown transcription mode." });
  }
  assert.deepEqual(fs.readdirSync(root).sort(), before);
  assert.equal(db.getSpeciesByName(alice.id, "Ficus_carica", root), null);

  // A refused name stores nothing either.
  assert.match((await invoke("create-species", "Carissa spinarum", [src], { mode: "gemini" })).error, /already exists/);
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), "ocr");
});

// Counts the saves of the database file while fn runs (as gbif-project.test.js does).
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

test("a run stores the mode asked for only when it changes", async () => {
  const root = makeRoot();
  fs.mkdirSync(path.join(root, "Carissa_spinarum")); // no pics/: each run stops before reading anything
  addSpecies(alice, root, "Carissa_spinarum");
  signIn(alice);
  const runOcr = () => invoke("run-voucher-pipeline", root, "Carissa_spinarum", { mode: "ocr" });
  assert.equal((await countSaves(runOcr)).saves, 1);
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), "ocr");
  assert.equal((await countSaves(runOcr)).saves, 0); // unchanged: the database is not saved again
  assert.equal(db.getSpeciesMode(alice.id, root, "Carissa_spinarum"), "ocr");
});

test("another account on the same folder gets Gemini; a species it does not have, too", async () => {
  const root = makeRoot();
  const dir = path.join(root, "Carissa_spinarum");
  fs.mkdirSync(path.join(dir, "pics"), { recursive: true });
  addSpecies(alice, root, "Carissa_spinarum");
  addSpecies(bob, root, "Carissa_spinarum");
  db.setSpeciesMode(alice.id, root, "Carissa_spinarum", "ocr");

  signIn(bob);
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "gemini");
  // Bob's species with OCR results but no stored mode (for example imported
  // with "Import existing species folders") follows those results.
  fs.writeFileSync(path.join(dir, "page.json"), JSON.stringify({ filename: "page.jpg", transcription_engine: "tesseract.js 7.0.0 (eng, LSTM)", ocr: "text" }));
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "ocr");
  assert.equal(await invoke("species-mode", root, "Quercus_alba"), "gemini");
  assert.equal(await invoke("species-mode", root, "../Carissa_spinarum"), "gemini");
});
