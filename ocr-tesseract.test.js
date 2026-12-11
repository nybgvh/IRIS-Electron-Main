const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ocr = require("./ocr-tesseract");

// "Carissa spinarum is a thorny evergreen shrub." in 24 px Georgia, as Chromium
// renders it: cropped from a page capture, halved and stored as a 1-bit PNG.
const TEXT_PNG = Buffer.from([
  "iVBORw0KGgoAAAANSUhEUgAAAgUAAAA4AQAAAABFnLb6AAAC4UlEQVR42u3Vz27TMBgA8ISgdYcwj1sPwd4bUMRlSFV95DUmIXFu",
  "1AOOFDUVRewy1S9QldfggESrIHKZ1hdA4GJEOLGYSCxRPZs1TbrxZzDBDTUHR8pn/yR/n74vhv7HJzPWwlpYC/+3oKoP8/PYyyIA",
  "LjkYaK3DUpBYaxmUEXG+CRXrVYTE+p1Afy0UB9JSCMOzW1RCer4JL5ZnlwjqojDlv0kUvYpA038VUBqevu3e7ic6g/Fco5k+7p5G",
  "VL+09L6mB0GUj/gyLehNpjtc4ec6gw/y0WmKSuGkxzYJMMdBUjdnY9BLru+2r9UUtJSlzB422aY5CdUGsGvGnm2Osy0jSKDBNttJ",
  "rRS0k9jekXeE+XBXzPaHZKNJ9kLtdJSr6WO4m9iNWSw5qPMn96E5dCMb81E9sYkIV0J25H72Bjge+i6PRv7DJhFcO6nyNKXQ9w6J",
  "iLOU3uMHU3gXdmKI4xHJD0nKK+GFp9oKv8VcLgW1FIJCcHxPEnGci6nLaQRx624MMVd+LkmaVkLiKdKqScx83+VxVgipdoCenQnD",
  "rif9bJqZUduiUQsbOzWEWbcQRCX0POUDi+HEWQjjUoCWNlfCuwS8bj+jH1utmwwhnMCLAtCOp7pgEmFZCINSQH11rxLku1y/F5qy",
  "LsZcIyy/E+i86alHkRjg44OFAMs83BLSWwko10xoGqulcDy4mIf9L81cdT7k3wtpJYz8hYCzXORzGimM7pysBD5ddtbHOpGdV0U1",
  "ieCR4wf1ZTWlu6hmU0iisHRFllIG8aC9qObQd1VDxLQQGDB2yPaW1QPMMdmk39vGRmNvomxLGcFkA5iMNLqBtISsWcwGPbJlI1bf",
  "3uka7dpSyPCgQZpon9NPvsUm/aiOn7b3JuoG0E4QboB+IWgw18AKbTBT0EafyPZOYH9F0x/n5GrQ/NSKVatGf5i0lwqyEqZ/K0yu",
  "KmToD8IY/a0Ql+8kWP8318JaWAtXFr4BbcrGEM+rxJAAAAAASUVORK5CYII=",
].join(""), "base64");

// A 320×200 white image, nativeImage.toJPEG(90).
const BLANK_JPEG = Buffer.from([
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMU",
  "FRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU",
  "FBQUFBQUFBT/wAARCADIAUADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QA",
  "FAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpgAAAAAAAAAAAAAAAAAAAAAAAA",
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//9k=",
].join(""), "base64");

const tmpDirs = [];
const tmpDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
test.after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

// ── Paths ─────────────────────────────────────────────────────────────────────

const MAC_ARCHIVE = "/Applications/IRIS.app/Contents/Resources/app.asar";
const WIN_ARCHIVE = "C:\\Program Files\\IRIS\\resources\\app.asar";

test("unpackedPath maps a path inside the app's archive to app.asar.unpacked", () => {
  assert.equal(ocr.unpackedPath(`${MAC_ARCHIVE}/node_modules/tesseract.js/src/x.js`, MAC_ARCHIVE, "/"),
    "/Applications/IRIS.app/Contents/Resources/app.asar.unpacked/node_modules/tesseract.js/src/x.js");
  assert.equal(ocr.unpackedPath(`${WIN_ARCHIVE}\\node_modules\\@tesseract.js-data\\eng\\4.0.0_best_int`, WIN_ARCHIVE, "\\"),
    "C:\\Program Files\\IRIS\\resources\\app.asar.unpacked\\node_modules\\@tesseract.js-data\\eng\\4.0.0_best_int");
});

test("unpackedPath maps only the app's archive, not a parent folder named app.asar", () => {
  const archive = "/x/app.asar/IRIS.app/Contents/Resources/app.asar";
  assert.equal(ocr.unpackedPath(`${archive}/node_modules/a.js`, archive, "/"),
    "/x/app.asar/IRIS.app/Contents/Resources/app.asar.unpacked/node_modules/a.js");
  // A checkout inside a folder named app.asar, run by Electron from node_modules.
  const dev = "/Users/me/app.asar/IRIS/node_modules/tesseract.js/src/x.js";
  assert.equal(ocr.unpackedPath(dev, "/Users/me/app.asar/IRIS/node_modules/electron/dist/Electron.app/Contents/Resources/app.asar", "/"), dev);
  assert.equal(ocr.unpackedPath(dev, null, "/"), dev);
});

test("unpackedPath leaves every other path alone", () => {
  for (const [p, sep] of [
    ["/Users/me/IRIS/node_modules/tesseract.js/src/x.js", "/"],
    ["/Applications/IRIS.app/Contents/Resources/app.asar.unpacked/node_modules/x.js", "/"], // already unpacked
    ["/Applications/IRIS.app/Contents/Resources/myapp.asar/node_modules/x.js", "/"],
    [MAC_ARCHIVE, "/"],                                                                   // the archive itself
    ["/Applications/IRIS.app/Contents/Resources/app.asarx/y", "/"],
    ["/r/app.asar/node_modules/x.js", "/"],                                               // some other archive
  ]) assert.equal(ocr.unpackedPath(p, MAC_ARCHIVE, sep), p);
  assert.equal(ocr.unpackedPath(`${WIN_ARCHIVE}/x`, WIN_ARCHIVE, "\\"), `${WIN_ARCHIVE}/x`); // other separator
});

test("unpackedPath maps nothing outside a packaged app, and uses the platform separator", () => {
  const p = path.join(path.sep, "r", "app.asar", "node_modules", "x.js");
  assert.equal(ocr.unpackedPath(p), p); // plain Node, or Electron's own Resources in development
  assert.equal(ocr.unpackedPath(p, path.join(path.sep, "r", "app.asar")), path.join(path.sep, "r", "app.asar.unpacked", "node_modules", "x.js"));
});

test("the worker reads only bundled local files: its script and the English LSTM data", () => {
  const { workerPath, corePath, langPath } = ocr.workerPaths();
  for (const p of [workerPath, corePath, langPath]) assert.ok(path.isAbsolute(p), p);
  assert.ok(fs.existsSync(workerPath), workerPath);
  assert.ok(fs.existsSync(path.join(corePath, "tesseract-core.wasm")), corePath);
  assert.equal(path.basename(langPath), "4.0.0_best_int");
  assert.equal(path.basename(path.dirname(langPath)), "eng");
  assert.ok(fs.existsSync(path.join(langPath, "eng.traineddata.gz")), langPath);
});

// ── The engine ────────────────────────────────────────────────────────────────

test("reads printed text, and an empty page gives empty text; nothing is cached", async () => {
  const cacheDir = path.join(tmpDir("iris-ocr-cache-"), "tessdata");
  const engine = ocr.createOcrEngine({ cacheDir });
  try {
    await engine.ready;
    const page = await engine.recognize(TEXT_PNG);
    assert.match(page.text, /Carissa spinarum/);
    assert.ok(page.confidence > 80, `confidence ${page.confidence}`);
    const blank = await engine.recognize(BLANK_JPEG);
    assert.equal(blank.text, "");
  } finally {
    await engine.terminate();
  }
  assert.equal(fs.existsSync(cacheDir), false); // cacheMethod "none": nothing written
});

test("terminate stops a read at once and the engine stays stopped", async () => {
  const engine = ocr.createOcrEngine({});
  await engine.ready;
  const reading = engine.recognize(TEXT_PNG);
  const stopped = engine.terminate();
  await assert.rejects(reading, /OCR was stopped/);
  await stopped;
  await assert.rejects(engine.recognize(TEXT_PNG), /OCR was stopped/);
  await engine.terminate(); // twice is fine
});

test("terminate during the start fails the start", async () => {
  const engine = ocr.createOcrEngine({});
  await engine.terminate();
  await assert.rejects(engine.ready, /OCR was stopped/);
  await assert.rejects(engine.recognize(TEXT_PNG), /OCR was stopped/);
});

test("an unreadable image fails that read only", async () => {
  const engine = ocr.createOcrEngine({});
  try {
    await assert.rejects(engine.recognize(Buffer.from("not an image")), /read image/);
    assert.match((await engine.recognize(TEXT_PNG)).text, /Carissa spinarum/);
  } finally {
    await engine.terminate();
  }
});

test("without Electron's nativeImage the image bytes are passed as they are", () => {
  assert.equal(ocr.imageForOcr(TEXT_PNG), TEXT_PNG);
});

// ── Packaging and broken packages ─────────────────────────────────────────────
// A folder like app.asar.unpacked: ocr-tesseract.js beside a node_modules that
// holds only the packages in package.json build.asarUnpack, without the files
// build.files leaves out. tesseract.js and every package with such files are
// real copies, so the worker thread resolves its modules there and nowhere
// else; the other packages are links (none of them requires another package).

const BUILD = require("./package.json").build;
const UNPACKED = BUILD.asarUnpack.map((glob) => {
  const m = /^node_modules\/(.+)\/\*\*$/.exec(glob);
  assert.ok(m, `asarUnpack entry ${glob} is not "node_modules/<package>/**"`);
  return m[1];
});

// The "!node_modules/…" entries of build.files (*, ** and {a,b} only).
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function globRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith("**", i)) { re += ".*"; i++; }
    else if (glob[i] === "*") re += "[^/]*";
    else if (glob[i] === "{") { const end = glob.indexOf("}", i); re += `(?:${glob.slice(i + 1, end).split(",").map(escapeRe).join("|")})`; i = end; }
    else re += escapeRe(glob[i]);
  }
  return new RegExp(`^${re}$`);
}
const EXCLUDED = BUILD.files.filter((f) => f.startsWith("!node_modules/")).map((f) => f.slice(1));
const EXCLUDED_RE = EXCLUDED.map(globRegExp);
const packaged = (src) => !EXCLUDED_RE.some((re) => re.test(path.relative(__dirname, src).split(path.sep).join("/")));

// emptyData leaves the English data out; damagedData puts a 0-byte file in its
// place. nestedCore puts tesseract.js-core inside tesseract.js's own
// node_modules, where electron-builder packages it (it is tesseract.js's
// dependency, not the app's).
function layoutDir({ omit = [], emptyData = false, damagedData = false, nestedCore = false } = {}) {
  const dir = tmpDir("iris-ocr-layout-");
  for (const f of ["ocr-tesseract.js", "image-normalize.js"]) fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
  for (const name of UNPACKED) {
    if (omit.includes(name)) continue;
    const from = path.join(__dirname, "node_modules", name);
    const to = nestedCore && name === "tesseract.js-core"
      ? path.join(dir, "node_modules", "tesseract.js", "node_modules", name)
      : path.join(dir, "node_modules", name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (name === "@tesseract.js-data/eng" && (emptyData || damagedData)) {
      fs.mkdirSync(path.join(to, "4.0.0_best_int"), { recursive: true });
      fs.copyFileSync(path.join(from, "package.json"), path.join(to, "package.json"));
      if (damagedData) fs.writeFileSync(path.join(to, "4.0.0_best_int", "eng.traineddata.gz"), "");
    } else if (name === "tesseract.js" || EXCLUDED.some((g) => g.startsWith(`node_modules/${name}/`))) {
      fs.cpSync(from, to, { recursive: true, filter: packaged });
    } else fs.symlinkSync(from, to, "junction");
  }
  return dir;
}
const unpackedLayout = (opts) => require(path.join(layoutDir(opts), "ocr-tesseract.js"));

test("the package leaves out the browser cores and packages, the legacy data and tesseract.js's bundles", () => {
  const dir = layoutDir();
  const nm = (...p) => path.join(dir, "node_modules", ...p);
  const emptyOrMissing = (d) => !fs.existsSync(d) || fs.readdirSync(d).length === 0;
  assert.deepEqual(fs.readdirSync(nm("tesseract.js-core")).filter((f) => f.endsWith(".wasm.js")), []);
  for (const d of [nm("@tesseract.js-data/eng", "4.0.0"), nm("tesseract.js", "dist"), nm("tesseract.js", "docs")]) assert.ok(emptyOrMissing(d), d);
  // tesseract.js 7.0.0's Node worker loads the plain, simd or relaxedsimd core,
  // never an -lstm one: it hands node/getCore.js the boolean lstmOnly, which
  // that file compares with OEM numbers, so the -lstm builds are left out.
  assert.deepEqual(fs.readdirSync(nm("tesseract.js-core")).filter((f) => /-lstm\./.test(f)), []);
  for (const core of ["tesseract-core", "tesseract-core-simd", "tesseract-core-relaxedsimd"]) {
    for (const ext of [".js", ".wasm"]) assert.ok(fs.existsSync(nm("tesseract.js-core", core + ext)), core + ext);
  }
  assert.ok(fs.existsSync(nm("@tesseract.js-data/eng", "4.0.0_best_int", "eng.traineddata.gz")));
  // Only tesseract.js's browser worker requires these; the Node worker uses zlib.
  for (const name of ["zlibjs", "idb-keyval"]) assert.equal(packaged(path.join(__dirname, "node_modules", name, "package.json")), false, name);
});

test("the worker thread needs no package beyond those in build.asarUnpack", async () => {
  assert.ok(UNPACKED.includes("tesseract.js") && UNPACKED.includes("tesseract.js-core") && UNPACKED.includes("@tesseract.js-data/eng"));
  const engine = unpackedLayout().createOcrEngine({});
  try {
    assert.match((await engine.recognize(TEXT_PNG)).text, /Carissa spinarum/);
  } finally {
    await engine.terminate();
  }
});

test("reads text when tesseract.js-core sits inside tesseract.js, as in a packaged app", async () => {
  const dir = layoutDir({ nestedCore: true });
  assert.equal(fs.existsSync(path.join(dir, "node_modules", "tesseract.js-core")), false);
  const packagedOcr = require(path.join(dir, "ocr-tesseract.js"));
  // realpath: the temp folder is a link on macOS, and require.resolve gives real paths.
  assert.equal(packagedOcr.workerPaths().corePath, path.join(fs.realpathSync(dir), "node_modules", "tesseract.js", "node_modules", "tesseract.js-core"));
  const engine = packagedOcr.createOcrEngine({});
  try {
    assert.match((await engine.recognize(TEXT_PNG)).text, /Carissa spinarum/);
  } finally {
    await engine.terminate();
  }
});

test("a worker thread that dies while starting fails the start, not the app", async () => {
  const engine = unpackedLayout({ omit: ["bmp-js"] }).createOcrEngine({});
  await assert.rejects(engine.ready, /Tesseract stopped: Cannot find module 'bmp-js'/);
  await assert.rejects(engine.recognize(TEXT_PNG), /Cannot find module 'bmp-js'/);
  await engine.terminate();
});

test("missing language data fails the start, with no download", async () => {
  const engine = unpackedLayout({ emptyData: true }).createOcrEngine({});
  await assert.rejects(engine.ready, (err) => {
    assert.match(err.message, /ENOENT/);
    assert.match(err.message, /4\.0\.0_best_int[\\/]eng\.traineddata\.gz/);
    return true;
  });
  await engine.terminate();
});

test("damaged language data fails the start without an uncaught error", async () => {
  const uncaught = [];
  const spy = (err) => uncaught.push(err);
  process.on("uncaughtException", spy);
  try {
    const engine = unpackedLayout({ damagedData: true }).createOcrEngine({});
    await assert.rejects(engine.ready, /initialization failed/);
    await new Promise((r) => setTimeout(r, 200)); // the worker's later answers arrive
    await engine.terminate();
  } finally {
    process.removeListener("uncaughtException", spy);
  }
  assert.deepEqual(uncaught.map((e) => String(e && e.message || e)), []);
});

test("every terminate() waits until the thread has exited, also one made while Cancel's runs", async () => {
  // A fresh copy of tesseract.js takes the Worker class when it starts its
  // first thread, so only this engine's thread is watched.
  const threads = require("node:worker_threads");
  const Worker = threads.Worker;
  const exits = [];
  threads.Worker = class extends Worker {
    constructor(...args) { super(...args); this.once("exit", () => exits.push(Date.now())); }
  };
  let engine;
  try { engine = unpackedLayout().createOcrEngine({}); } finally { threads.Worker = Worker; }
  await engine.ready;
  const reading = assert.rejects(engine.recognize(TEXT_PNG), /OCR was stopped/);
  const cancel = engine.terminate(); // Cancel's call, not awaited
  await engine.terminate();          // the run's own call when it ends
  assert.equal(exits.length, 1);
  await reading;
  await cancel;
  await engine.terminate();
  assert.equal(exits.length, 1);
});
