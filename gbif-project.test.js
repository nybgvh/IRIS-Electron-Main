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
