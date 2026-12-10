const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const imageNormalize = require("./image-normalize");

// Loads main.js with Electron stubbed out (as delete-species.test.js does) to
// reach countPendingImages. image-normalize.js is the real module.
function loadMain() {
  const context = vm.createContext({
    console, process, __dirname, module: { exports: {} },
    require(name) {
      if (name === "electron") return {
        app: { getPath: () => __dirname, whenReady: () => new Promise(() => {}), on() {} },
        ipcMain: { handle() {} },
      };
      if (name === "dotenv") return { config() {} };
      if (name === "./image-normalize") return imageNormalize;
      if (name.startsWith("./")) return {};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "main.js"), "utf8"), context);
  return context;
}

const main = loadMain();
const { countPendingImages } = main;
const IMG_EXTS = vm.runInContext("IMG_EXTS", main);

const roots = [];
test.after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

// A root with one species: `pics` are file names in pics/, `results` are the
// stems that already have a <stem>.json next to pics/.
function makeSpecies(pics, results = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-pending-"));
  roots.push(root);
  const dir  = path.join(root, "Quercus_alba");
  fs.mkdirSync(path.join(dir, "pics"), { recursive: true });
  for (const f of pics) fs.writeFileSync(path.join(dir, "pics", f), "image");
  for (const s of results) fs.writeFileSync(path.join(dir, `${s}.json`), "{}");
  return { root, dir };
}

function listTree(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).sort();
}

test("counts the images that have no result yet", () => {
  const { root } = makeSpecies(["a.jpg", "b.png", "c.webp", "d.jpeg", "e.jpg"], ["a", "c", "e"]);
  assert.equal(countPendingImages(root, "Quercus_alba"), 2);
});

test("is zero when every image has a result", () => {
  const { root } = makeSpecies(["a.jpg", "b.png"], ["a", "b"]);
  assert.equal(countPendingImages(root, "Quercus_alba"), 0);
});

test("is zero without a pics folder or without images", () => {
  const { root, dir } = makeSpecies(["notes.txt", ".DS_Store", "x.pdf"]);
  assert.equal(countPendingImages(root, "Quercus_alba"), 0);
  fs.rmSync(path.join(dir, "pics"), { recursive: true });
  assert.equal(countPendingImages(root, "Quercus_alba"), 0);
});

test("counts an original and its JPEG copy once", () => {
  const { root } = makeSpecies(["a.tif", "a.jpg", "b.heic", "c.jpg"], ["c"]);
  assert.equal(countPendingImages(root, "Quercus_alba"), 2);
});

test("only a result next to pics/ counts, not other JSON files", () => {
  const { root, dir } = makeSpecies(["a.jpg", "b.jpg"]);
  fs.writeFileSync(path.join(dir, "pics", "a.json"), "{}");
  fs.writeFileSync(path.join(dir, "red_list_summary_rd.json"), "{}");
  assert.equal(countPendingImages(root, "Quercus_alba"), 2);
});

test("only reads the folder", () => {
  const { root, dir } = makeSpecies(["a.tif", "b.bmp", "c.jpg"], ["c"]);
  const before = listTree(dir);
  assert.equal(countPendingImages(root, "Quercus_alba"), 2);
  assert.deepEqual(listTree(dir), before); // no JPEG copies written, nothing removed
});

test("matches what a transcription run would process", async () => {
  // Every convertible image already has its copy, so normalizePics writes nothing.
  const { root, dir } = makeSpecies(
    ["a.jpg", "b.png", "c.tif", "c.jpg", "d.jp2", "d.jpg", "e.webp", "f.jfif", "notes.txt"],
    ["a", "d"],
  );
  const images = await imageNormalize.normalizePics(path.join(dir, "pics"), IMG_EXTS);
  const toRun  = images.filter(img => !fs.existsSync(path.join(dir, `${path.basename(img, path.extname(img))}.json`)));
  assert.equal(countPendingImages(root, "Quercus_alba"), toRun.length);
  assert.equal(toRun.length, 4);
});
