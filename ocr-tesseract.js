/*
 * Offline OCR for printed text (textbook pages, documents) with tesseract.js,
 * English only, with the LSTM data bundled in @tesseract.js-data/eng.
 *
 * It never touches the network: langPath is only ever the bundled folder (a
 * missing file fails the start; there is no download fallback), and
 * cacheMethod "none" means no copy saved on an earlier run can stand in for,
 * or hide, a broken bundle.
 *
 * tesseract.js runs Tesseract in a Node worker thread, which loads its script,
 * the core and the language data with plain fs. In a packaged app those files
 * are unpacked next to app.asar (package.json build.asarUnpack), so every path
 * the thread gets goes through unpackedPath().
 */

const fs = require("fs");
const path = require("path");
const imageNormalize = require("./image-normalize");

const ENGINE_NAME   = "tesseract.js 7.0.0 (eng, LSTM)"; // transcription_engine of the records
const LANG          = "eng";
const OEM_LSTM_ONLY = 1;

// The app's own archive, <resources>/app.asar, or null without one (plain
// Node). In development resourcesPath is Electron's own Resources folder, so
// no path of the checkout lies inside it. require.resolve gives real paths,
// so the archive is compared by its real path too.
function appArchive() {
  if (!process.resourcesPath) return null;
  try { return path.join(fs.realpathSync(process.resourcesPath), "app.asar"); } catch (_) { return null; }
}

// "<archive>/<…>" → "<archive>.unpacked/<…>"; any other path is returned as it
// is, also one that passes through some other folder named app.asar. `archive`
// and `sep` are parameters only so tests can check both platforms.
function unpackedPath(p, archive = appArchive(), sep = path.sep) {
  if (!archive) return p;
  const prefix = archive + sep;
  return p.startsWith(prefix) ? `${archive}.unpacked${sep}${p.slice(prefix.length)}` : p;
}

// Everything the worker thread reads. corePath is passed for completeness:
// tesseract.js 7's Node worker ignores it and requires the core from beside
// its own (unpacked) script. The core is tesseract.js's dependency, not the
// app's, and electron-builder packages it inside tesseract.js's own
// node_modules, so it is looked up from tesseract.js's folder.
function workerPaths() {
  const pkgDir = (name, from) => path.dirname(require.resolve(`${name}/package.json`, from ? { paths: [from] } : undefined));
  return {
    workerPath: unpackedPath(require.resolve("tesseract.js/src/worker-script/node/index.js")),
    corePath:   unpackedPath(pkgDir("tesseract.js-core", pkgDir("tesseract.js"))),
    langPath:   unpackedPath(path.join(pkgDir("@tesseract.js-data/eng"), "4.0.0_best_int")),
  };
}

// tesseract.js 7.0.0 never listens for its worker thread's "error" event (it
// sets a browser-style onerror, which a Node Worker ignores), so a thread that
// dies, for example with a module or the .wasm missing from a broken package,
// would throw in the main process. It starts the thread synchronously inside
// createWorker() through src/worker/node/spawnWorker.js; that module is
// wrapped before tesseract.js first loads, so the engine being started gets
// the thread and listens to it.
//
// tesseract.js 7.0.0 also answers a failed initialize (damaged language data)
// with a reject and then a resolve. The second answer finds no pending promise
// and would throw in the main process, which Electron shows as an error
// dialog. The start has already failed through the reject and errorHandler,
// so src/worker/node/onMessage.js is wrapped too and the extra answer ignored.
let onSpawn = null;
let tesseract = null;
function loadTesseract() {
  if (tesseract) return tesseract;
  const spawnFile = require.resolve("tesseract.js/src/worker/node/spawnWorker.js");
  const spawn = require(spawnFile);
  const guardedSpawn = (options) => {
    const thread = spawn(options);
    if (onSpawn) onSpawn(thread);
    return thread;
  };
  require.cache[spawnFile].exports = guardedSpawn;
  const onMessageFile = require.resolve("tesseract.js/src/worker/node/onMessage.js");
  require(onMessageFile);
  const guardedOnMessage = (thread, handler) => thread.on("message", (packet) => {
    try { handler(packet); } catch (_) { /* a second answer to a failed initialize */ }
  });
  require.cache[onMessageFile].exports = guardedOnMessage;
  const loaded = require("tesseract.js");
  const nodeWorker = require("tesseract.js/src/worker/node/index.js");
  if (nodeWorker.spawnWorker !== guardedSpawn || nodeWorker.onMessage !== guardedOnMessage) {
    throw new Error("tesseract.js was loaded before its worker thread could be guarded");
  }
  tesseract = loaded;
  return tesseract;
}

// tesseract.js reports errors as strings like "Error: ENOENT: …".
function asError(e) {
  if (e instanceof Error) return e;
  return new Error(String(e == null ? "unknown error" : e).replace(/^Error: /, ""));
}

// One Tesseract worker. It starts at once; `ready` settles when it has loaded
// the English data (or failed to). recognize(bytes) → { text, confidence }
// reads one image at a time. terminate() stops the thread at once, also while
// it starts or reads, and rejects the call in flight; it resolves when the
// thread has exited.
function createOcrEngine({ cacheDir } = {}) {
  let worker  = null;  // the tesseract.js worker, once started
  let thread  = null;  // its Node worker thread
  let stopped = null;  // Error once terminate() ran or the thread died
  let reject  = null;  // rejects the start or the recognize in flight
  let exiting = null;  // settles when terminate() has stopped the thread

  const failPending = (err) => { const r = reject; reject = null; if (r) r(err); };
  const threadGone = (err) => { if (!stopped) stopped = err; failPending(stopped); };

  // Runs one tesseract.js call. Errors Tesseract reports, the thread dying and
  // terminate() reject it at once: a call in flight when the thread goes away
  // would otherwise never settle.
  const guarded = (call) => new Promise((resolve, rej) => {
    if (stopped) return rej(stopped);
    if (reject)  return rej(new Error("OCR is already reading an image."));
    reject = rej;
    const settle = (fn) => (v) => { if (reject === rej) reject = null; fn(v); };
    let pending;
    try { pending = call(); } catch (e) { return settle(rej)(asError(e)); }
    Promise.resolve(pending).then(settle(resolve), (e) => settle(rej)(asError(e)));
  });

  const ready = guarded(() => {
    const { createWorker } = loadTesseract();
    onSpawn = (t) => {
      thread = t;
      t.on("error", (err) => threadGone(new Error(`Tesseract stopped: ${err && err.message || err}`)));
      t.on("exit", (code) => threadGone(new Error(`Tesseract stopped unexpectedly (exit code ${code}).`)));
    };
    try {
      return createWorker(LANG, OEM_LSTM_ONLY, {
        ...workerPaths(),
        cachePath:    cacheDir,
        cacheMethod:  "none",
        errorHandler: (data) => failPending(asError(data)),
      });
    } finally {
      onSpawn = null;
    }
  }).then((w) => { worker = w; return w; });
  ready.catch(() => {}); // the caller sees a failed start through `ready` or recognize()

  return {
    ready,
    async recognize(bytes) {
      await ready;
      const { data } = await guarded(() => worker.recognize(bytes));
      return { text: String((data && data.text) || "").trim(), confidence: data ? data.confidence : 0 };
    },
    async terminate() {
      if (!stopped) stopped = new Error("OCR was stopped.");
      failPending(stopped);
      // Every call waits for the same exit, also one made while an earlier
      // call (such as Cancel's) is still stopping the thread.
      if (thread) {
        const t = thread;
        thread = null;
        try { exiting = Promise.resolve(t.terminate()).then(() => {}, () => {}); } catch (_) {}
      }
      await exiting;
    },
  };
}

// The bytes Tesseract reads for one image. A PNG/JPEG that nativeImage decodes
// and that must be turned upright by its EXIF orientation (nativeImage ignores
// the tag) or scaled to 16 MP is re-encoded as PNG: no EXIF reaches Tesseract,
// so it cannot turn the image a second time, and the decoded pixels are kept
// exactly. The cap applies before the turn, so a large photo is never copied
// at full size. An upright image within the cap, and anything else (no
// nativeImage, WebP), is passed as it is: toPNG is slow and runs on the main
// thread. An upright image is re-encoded too when tesseract.js would turn it
// (see tesseractOrientation).
function imageForOcr(bytes) {
  let scaled = false;
  const decoded = imageNormalize.uprightImage(bytes, (width, height) => {
    if (width * height <= imageNormalize.MAX_PIXELS) return null;
    scaled = true;
    const scale = Math.sqrt(imageNormalize.MAX_PIXELS / (width * height));
    return { width: Math.floor(width * scale), height: Math.floor(height * scale) };
  });
  if (!decoded || (decoded.orientation === 1 && !scaled && tesseractOrientation(bytes) === 1)) return bytes;
  return decoded.image.toPNG();
}

// The orientation tesseract.js 7 reads for itself: a big-endian Orientation
// entry anywhere in the first 500 bytes, in any IFD. This is its own check
// (worker-script/utils/setImage.js), so it can differ from readExifOrientation,
// which reads IFD0 only.
function tesseractOrientation(bytes) {
  const head = Array.from(bytes.subarray(0, 500)).join(" ");
  return parseInt(head.match(/1 18 0 3 0 0 0 1 0 (\d)/)?.[1], 10) || 1;
}

module.exports = { createOcrEngine, imageForOcr, unpackedPath, workerPaths, ENGINE_NAME };
