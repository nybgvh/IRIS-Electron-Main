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

// ── Images OCR found no text in ───────────────────────────────────────────────

const { readNoText, markNoText, unmarkNoText, transcribeMode } = main;
const NO_TEXT_LIST = vm.runInContext("NO_TEXT_LIST", main);

test("the no-text list round trip: mark, read, unmark", () => {
  const { dir } = makeSpecies(["a.jpg", "b.jpg"]);
  assert.deepEqual(Array.from(readNoText(dir)), []);               // no list yet
  markNoText(dir, "b.jpg");
  markNoText(dir, "a.jpg");
  markNoText(dir, "b.jpg");                                        // listed once
  assert.deepEqual(Array.from(readNoText(dir)), ["a.jpg", "b.jpg"]);
  assert.equal(NO_TEXT_LIST, path.join("vv_run", "ocr_no_text.json"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, NO_TEXT_LIST), "utf-8")), { files: ["a.jpg", "b.jpg"] });
  unmarkNoText(dir, ["a", "zzz"]);                                 // by stem, like <stem>.json
  assert.deepEqual(Array.from(readNoText(dir)), ["b.jpg"]);
  unmarkNoText(dir, ["b"]);
  assert.deepEqual(Array.from(readNoText(dir)), []);
});

test("the no-text list is never counted as a specimen", () => {
  const { dir } = makeSpecies(["a.jpg"]);
  markNoText(dir, "a.jpg");
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith(".json")), []);
});

test("images OCR found no text in are pending for Gemini but not for OCR", () => {
  const { root, dir } = makeSpecies(["a.jpg", "b.tif", "b.jpg", "c.png", "d.jpg"], ["d"]);
  markNoText(dir, "a.jpg");
  markNoText(dir, "b.jpg");                                        // the JPEG copy of b.tif
  assert.equal(countPendingImages(root, "Quercus_alba"), 3);
  assert.equal(countPendingImages(root, "Quercus_alba", "gemini"), 3);
  assert.equal(countPendingImages(root, "Quercus_alba", "ocr"), 1);
  unmarkNoText(dir, ["a"]);                                        // a new copy of a.jpg was added
  assert.equal(countPendingImages(root, "Quercus_alba", "ocr"), 2);
});

test("an unreadable no-text list counts as empty", () => {
  const { root, dir } = makeSpecies(["a.jpg", "b.jpg"]);
  fs.mkdirSync(path.join(dir, "vv_run"));
  for (const content of ["{ not json", "null", "[]", '{"files":"a.jpg"}', '{"files":[1,null,{}]}']) {
    fs.writeFileSync(path.join(dir, NO_TEXT_LIST), content);
    assert.deepEqual(Array.from(readNoText(dir)), [], content);
    assert.equal(countPendingImages(root, "Quercus_alba", "ocr"), 2, content);
  }
  fs.writeFileSync(path.join(dir, NO_TEXT_LIST), '{"files":["a.jpg",7]}');
  assert.deepEqual(Array.from(readNoText(dir)), ["a.jpg"]);
  markNoText(dir, "b.jpg");                                        // rewrites a clean list
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, NO_TEXT_LIST), "utf-8")), { files: ["a.jpg", "b.jpg"] });
});

test("transcription mode: gemini by default, ocr on request, anything else refused", () => {
  assert.equal(transcribeMode(undefined), "gemini");
  assert.equal(transcribeMode(null), "gemini");
  assert.equal(transcribeMode({}), "gemini");
  assert.equal(transcribeMode({ mode: undefined }), "gemini");
  assert.equal(transcribeMode({ mode: "gemini" }), "gemini");
  assert.equal(transcribeMode({ mode: "ocr" }), "ocr");
  for (const bad of ["ocr", 1, { mode: "OCR" }, { mode: "tesseract" }, { mode: "" }, { mode: ["ocr"] }]) {
    assert.equal(transcribeMode(bad), null, JSON.stringify(bad));
  }
});
