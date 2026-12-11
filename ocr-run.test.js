const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const imageNormalize = require("./image-normalize");

// A stand-in for ocr-tesseract.js (the real engine is tested in
// ocr-tesseract.test.js). An image file's content decides what it "reads":
// "TEXT:<text>", "BLANK" (no text), "BAD" (the read fails) or "HOLD" (the
// read waits until the engine is terminated).
const fakeOcr = {
  ENGINE_NAME: "tesseract.js 7.0.0 (eng, LSTM)",
  startError: null,      // set to make the next engine fail to start
  engines: [],           // every engine made, with what happened to it
  imageForOcr: (bytes) => bytes,
  createOcrEngine(opts) {
    const e = { opts, terminated: 0, inFlight: 0, maxInFlight: 0, reads: [] };
    let stop;
    const stopped = new Promise((_, reject) => { stop = reject; });
    stopped.catch(() => {});
    e.ready = fakeOcr.startError ? Promise.reject(fakeOcr.startError) : Promise.resolve();
    e.ready.catch(() => {});
    e.recognize = async (bytes) => {
      await e.ready;
      e.inFlight++; e.maxInFlight = Math.max(e.maxInFlight, e.inFlight);
      try {
        const s = bytes.toString();
        e.reads.push(s);
        await new Promise(r => setTimeout(r, 2));
        if (s === "HOLD") await stopped;
        if (s === "BAD") throw new Error("Error attempting to read image.");
        if (s === "BLANK") return { text: "", confidence: 0 };
        return { text: s.replace(/^TEXT:/, ""), confidence: 95 };
      } finally { e.inFlight--; }
    };
    e.terminate = async () => { e.terminated++; stop(new Error("OCR was stopped.")); };
    fakeOcr.engines.push(e);
    return e;
  },
};

// A stand-in for the Gemini emulator, so a Gemini run never leaves the
// computer: every image it gets "reads" as a label.
const fakeEmulator = {
  calls: [],
  createLimiter: () => (fn) => fn(),
  async processImage(file) {
    fakeEmulator.calls.push(file.filename);
    return { ocr: "label", formatted_json: { scientificName: "Carissa spinarum" } };
  },
};

// Only what pending-images and the species' stored modes ask: every species
// is known to user 5.
const fakeDb = {
  getSpeciesByName: (userId) => (userId === 5 ? { id: 1 } : undefined),
  modes: new Map(),
  getSpeciesMode(userId, rootDir, name) { return this.modes.get(`${userId}|${rootDir}|${name}`) ?? null; },
  setSpeciesMode(userId, rootDir, name, mode) { this.modes.set(`${userId}|${rootDir}|${name}`, mode); },
};

let userData;
const roots = [];
const handlers = {};
const events = [];
let main;

// Loads main.js with Electron stubbed out (as gbif-project.test.js does), its
// IPC handlers captured and "voucher-event" messages recorded.
function loadMain() {
  const context = vm.createContext({
    console, process, __dirname, module: { exports: {} }, setTimeout, AbortController,
    require(name) {
      if (name === "electron") return {
        app: { getPath: () => userData, whenReady: () => new Promise(() => {}), on() {} },
        ipcMain: { handle(channel, fn) { handlers[channel] = fn; } },
      };
      if (name === "dotenv") return { config() {} };
      if (name === "./image-normalize") return imageNormalize;
      if (name === "./ocr-tesseract") return fakeOcr;
      if (name === "./vouchervision-emulator") return fakeEmulator;
      if (name === "./database") return fakeDb;
      if (name.startsWith("./")) return {};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "main.js"), "utf8"), context);
  context.fakeWindow = {
    isDestroyed: () => false,
    webContents: { mainFrame: {}, send: (channel, msg) => events.push({ channel, ...JSON.parse(JSON.stringify(msg)) }) },
  };
  vm.runInContext("mainWindow = fakeWindow; currentUser = { id: 5, emailVerified: true };", context);
  return context;
}

test.before(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "iris-ocr-run-ud-"));
  main = loadMain();
});
test.after(() => {
  fs.rmSync(userData, { recursive: true, force: true });
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

// A species whose pics/ holds `pics` ({ name: content }); `results` are stems
// that already have a <stem>.json.
function makeSpecies(pics, results = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-ocr-run-"));
  roots.push(root);
  const dir = path.join(root, "Carissa_spinarum");
  fs.mkdirSync(path.join(dir, "pics"), { recursive: true });
  for (const [f, content] of Object.entries(pics)) fs.writeFileSync(path.join(dir, "pics", f), content);
  for (const s of results) fs.writeFileSync(path.join(dir, `${s}.json`), JSON.stringify({ filename: `${s}.jpg`, ocr: "earlier" }));
  return { root, dir };
}

const appEvent = () => ({ sender: main.fakeWindow.webContents, senderFrame: main.fakeWindow.webContents.mainFrame });
const invoke = (channel, ...args) => handlers[channel](appEvent(), ...args);
const run = async (root, opts) => {
  events.length = 0;
  const result = await invoke("run-voucher-pipeline", root, "Carissa_spinarum", opts);
  return { result: JSON.parse(JSON.stringify(result)), events: events.slice() };
};
const messages = (evs, kind) => evs.filter(e => e.event === kind || e.status === kind).map(e => e.message);
const lastEngine = () => fakeOcr.engines[fakeOcr.engines.length - 1];

test("OCR mode needs no API key; it reads one image at a time and writes the text records", async () => {
  const { root, dir } = makeSpecies({
    "page1.jpg": "TEXT:Carissa spinarum is a thorny evergreen shrub.",
    "page2.jpg": "BLANK",
    "page3.png": "BAD",
    "page4.jpg": "TEXT:Collected in Kenya.",
  });
  const { result, events: evs } = await run(root, { mode: "ocr" });
  assert.deepEqual(result, { ok: true });
  const engine = lastEngine();
  assert.equal(engine.maxInFlight, 1);
  assert.equal(engine.reads.length, 4);
  assert.ok(engine.terminated >= 1);
  assert.equal(engine.opts.cacheDir, path.join(userData, "tessdata"));

  const record = JSON.parse(fs.readFileSync(path.join(dir, "page1.json"), "utf-8"));
  assert.deepEqual(Object.keys(record), ["filename", "transcription_engine", "ocr", "formatted_json"]);
  assert.deepEqual(record, {
    filename: "page1.jpg", transcription_engine: "tesseract.js 7.0.0 (eng, LSTM)",
    ocr: "Carissa spinarum is a thorny evergreen shrub.", formatted_json: {},
  });
  assert.ok(fs.existsSync(path.join(dir, "page4.json")));
  assert.ok(!fs.existsSync(path.join(dir, "page2.json")) && !fs.existsSync(path.join(dir, "page3.json")));

  assert.ok(messages(evs, "log").includes("Backend: Tesseract OCR (English, on this computer)"));
  const warnings = messages(evs, "warn");
  assert.ok(warnings.includes("page2.jpg: no text recognized"));
  assert.ok(warnings.some(w => w.startsWith("page3.png: could not read the text (")));
  assert.ok(!evs.some(e => /Gemini/.test(e.message || "")));
  const done = evs.find(e => e.event === "done");
  assert.deepEqual([done.succeeded, done.failed, done.cleanup], [2, 2, undefined]);
  assert.equal(evs[evs.length - 1].event, "closed");
  assert.equal(evs[evs.length - 1].code, 0);
  for (const e of evs.filter(e => typeof e.total === "number")) assert.equal(e.total, 4);

  // The blank page is listed, so OCR no longer counts it as waiting; Gemini still does.
  assert.deepEqual(Array.from(main.readNoText(dir)), ["page2.jpg"]);
  assert.equal(main.countPendingImages(root, "Carissa_spinarum", "ocr"), 1);
  assert.equal(main.countPendingImages(root, "Carissa_spinarum", "gemini"), 2);

  // The next OCR run reads only the image that failed.
  const again = await run(root, { mode: "ocr" });
  assert.deepEqual(lastEngine().reads, ["BAD"]);
  assert.ok(messages(again.events, "log").includes("Skipping 2 already-transcribed image(s)."));
  assert.ok(messages(again.events, "log").includes("Skipping 1 image(s) in which OCR found no text before."));
  assert.deepEqual(again.events.find(e => e.event === "error"), { channel: "voucher-event", event: "error", message: "No text could be read in the new images (1 failed)." });
});

test("with nothing left to read no engine is started", async () => {
  const { root, dir } = makeSpecies({ "a.jpg": "TEXT:x", "b.jpg": "BLANK" }, ["a"]);
  main.markNoText(dir, "b.jpg");
  const before = fakeOcr.engines.length;
  const { events: evs } = await run(root, { mode: "ocr" });
  assert.equal(fakeOcr.engines.length, before);
  assert.ok(messages(evs, "complete").includes("Nothing new to process: 1 image(s) already transcribed, 1 with no text found before."));
  assert.equal(evs[evs.length - 1].code, 0);
});

test("a run where no page has text asks for the same cleanup as a failed Gemini run", async () => {
  const { root } = makeSpecies({ "a.jpg": "BLANK", "b.jpg": "BLANK" });
  const { events: evs } = await run(root, { mode: "ocr" });
  const done = evs.find(e => e.event === "done");
  assert.deepEqual([done.succeeded, done.failed, done.cleanup], [0, 2, true]);
  assert.ok(messages(evs, "complete").includes("No text could be read (2 failed)."));
});

test("pages OCR found no text in stay open to Gemini, and a run with only those is not a success", async () => {
  const { root } = makeSpecies({ "a.jpg": "BLANK", "b.jpg": "BLANK" });
  await run(root, { mode: "ocr" });
  assert.equal(await invoke("pending-images", root, "Carissa_spinarum", { mode: "ocr" }), 0);
  assert.equal(await invoke("pending-images", root, "Carissa_spinarum", { mode: "gemini" }), 2);

  const before = fakeOcr.engines.length;
  const { result, events: evs } = await run(root, { mode: "ocr" });
  assert.deepEqual(result, { ok: true });
  assert.equal(fakeOcr.engines.length, before);
  assert.deepEqual(evs.slice(-2), [
    { channel: "voucher-event", event: "error", message: "OCR found no text in any of the 2 image(s) before. Try Transcribe labels (Gemini) on the species page." },
    { channel: "voucher-event", event: "closed", code: 1 },
  ]);
  assert.ok(!evs.some(e => e.event === "done"));
});

test("if Tesseract cannot start the run fails with a clear message and nothing is written", async () => {
  const { root, dir } = makeSpecies({ "a.jpg": "TEXT:x" });
  fakeOcr.startError = new Error("ENOENT: no such file or directory, open '/x/eng.traineddata.gz'");
  try {
    const { result, events: evs } = await run(root, { mode: "ocr" });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(evs.slice(-2), [
      { channel: "voucher-event", event: "fatal", message: "Could not start Tesseract: ENOENT: no such file or directory, open '/x/eng.traineddata.gz'" },
      { channel: "voucher-event", event: "closed", code: 1 },
    ]);
    assert.ok(!evs.some(e => e.event === "done"));
    assert.ok(lastEngine().terminated >= 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["pics"]);
  } finally {
    fakeOcr.startError = null;
  }
  // The run is over: another one may start.
  assert.deepEqual((await run(root, { mode: "ocr" })).result, { ok: true });
});

test("cancel stops the OCR engine at once and ends the run", async () => {
  const { root, dir } = makeSpecies({ "a.jpg": "TEXT:first", "b.jpg": "HOLD", "c.jpg": "TEXT:never" });
  events.length = 0;
  const running = invoke("run-voucher-pipeline", root, "Carissa_spinarum", { mode: "ocr" });
  while (!(lastEngine().reads.includes("HOLD"))) await new Promise(r => setTimeout(r, 2));
  assert.equal(await invoke("cancel-pipeline"), true);
  await running;
  assert.ok(lastEngine().terminated >= 1);
  assert.deepEqual(lastEngine().reads, ["TEXT:first", "HOLD"]);
  assert.ok(fs.existsSync(path.join(dir, "a.json")));
  assert.ok(!fs.existsSync(path.join(dir, "b.json")) && !fs.existsSync(path.join(dir, "c.json")));
  assert.deepEqual(events[events.length - 1], { channel: "voucher-event", event: "closed", code: 1 });
  assert.ok(!events.some(e => e.event === "done" || e.event === "fatal"));
  assert.equal(await invoke("cancel-pipeline"), false); // nothing is running any more
});

test("run-voucher-pipeline checks the mode; Gemini still needs its key", async () => {
  const { root } = makeSpecies({ "a.jpg": "TEXT:x" });
  for (const bad of [{ mode: "tesseract" }, { mode: "OCR" }, "ocr"]) {
    assert.deepEqual((await run(root, bad)).result, { error: "Unknown transcription mode." });
  }
  for (const opts of [undefined, {}, { mode: "gemini" }]) {
    const { result, events: evs } = await run(root, opts);
    assert.deepEqual(result, { error: "No Gemini API key set. Add it in Settings." });
    assert.equal(evs.length, 0);
  }
});

test("a mode asked for sticks for the species' later runs; a refused run stores nothing", async () => {
  const { root, dir } = makeSpecies({ "a.jpg": "TEXT:x", "b.jpg": "TEXT:y" }, ["a"]);
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "gemini");
  assert.deepEqual((await run(root)).result, { error: "No Gemini API key set. Add it in Settings." });

  assert.deepEqual((await run(root, { mode: "ocr" })).result, { ok: true });
  assert.equal(fakeDb.getSpeciesMode(5, root, "Carissa_spinarum"), "ocr");
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "ocr");

  // Add Images: a run without a mode reads the new image with OCR, no key needed.
  fs.writeFileSync(path.join(dir, "pics", "c.jpg"), "TEXT:z");
  assert.deepEqual((await run(root)).result, { ok: true });
  assert.deepEqual(lastEngine().reads, ["TEXT:z"]);

  fs.writeFileSync(path.join(dir, "pics", "d.jpg"), "TEXT:w");
  assert.deepEqual((await run(root, { mode: "gemini" })).result, { error: "No Gemini API key set. Add it in Settings." });
  assert.equal(fakeDb.getSpeciesMode(5, root, "Carissa_spinarum"), "ocr");
});

// A Gemini key in settings.json for `fn` only, so later tests see none.
async function withGeminiKey(fn) {
  const file = path.join(userData, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ geminiApiKey: "test-key" }));
  try { return await fn(); } finally { fs.rmSync(file, { force: true }); }
}

test("a Gemini retry of only the pages OCR found no text in keeps the species' mode", async () => {
  const { root, dir } = makeSpecies({ "p1.jpg": "TEXT:Carissa spinarum is a thorny evergreen shrub.", "p2.jpg": "BLANK" });
  assert.deepEqual((await run(root, { mode: "ocr" })).result, { ok: true });
  assert.equal(fakeDb.getSpeciesMode(5, root, "Carissa_spinarum"), "ocr");
  // The retry box offers Gemini only: nothing is left for OCR.
  assert.equal(await invoke("pending-images", root, "Carissa_spinarum", { mode: "ocr" }), 0);
  assert.equal(await invoke("pending-images", root, "Carissa_spinarum", { mode: "gemini" }), 1);

  await withGeminiKey(async () => {
    fakeEmulator.calls.length = 0;
    assert.deepEqual((await run(root, { mode: "gemini", keepMode: true })).result, { ok: true });
    assert.deepEqual(fakeEmulator.calls, ["p2.jpg"]);
    assert.ok(fs.existsSync(path.join(dir, "p2.json")));
    assert.equal(fakeDb.getSpeciesMode(5, root, "Carissa_spinarum"), "ocr");
    assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "ocr");

    // Add Images afterward still reads with OCR.
    fs.writeFileSync(path.join(dir, "pics", "p3.jpg"), "TEXT:Collected in Kenya.");
    assert.deepEqual((await run(root)).result, { ok: true });
    assert.deepEqual(lastEngine().reads, ["TEXT:Collected in Kenya."]);

    // A box that offered both buttons: the choice sticks, as before.
    fs.writeFileSync(path.join(dir, "pics", "p4.jpg"), "TEXT:x");
    assert.deepEqual((await run(root, { mode: "gemini" })).result, { ok: true });
    assert.equal(fakeDb.getSpeciesMode(5, root, "Carissa_spinarum"), "gemini");
  });
});

test("a kept mode is stored when the species had none, so the retry's results cannot change it", async () => {
  const { root, dir } = makeSpecies({ "a.jpg": "TEXT:x", "b.jpg": "BLANK" }, ["a"]);
  fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ filename: "a.jpg", transcription_engine: "tesseract.js 7.0.0 (eng, LSTM)", ocr: "x", formatted_json: {} }));
  fs.utimesSync(path.join(dir, "a.json"), 1_700_000_000, 1_700_000_000);
  main.markNoText(dir, "b.jpg");
  assert.equal(fakeDb.getSpeciesMode(5, root, "Carissa_spinarum"), null);
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "ocr");

  await withGeminiKey(async () => {
    assert.deepEqual((await run(root, { mode: "gemini", keepMode: true })).result, { ok: true });
  });
  assert.ok(fs.existsSync(path.join(dir, "b.json"))); // a Gemini result, now the newest
  assert.equal(fakeDb.getSpeciesMode(5, root, "Carissa_spinarum"), "ocr");
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "ocr");
});

test("without a stored mode a run follows the engine of the species' newest result", async () => {
  const { root, dir } = makeSpecies({ "a.jpg": "TEXT:x", "b.jpg": "TEXT:y", "c.jpg": "TEXT:z" }, ["a", "b"]);
  const ocrRecord = { filename: "b.jpg", transcription_engine: "tesseract.js 7.0.0 (eng, LSTM)", ocr: "y", formatted_json: {} };
  fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify(ocrRecord));
  const at = (stem, seconds) => fs.utimesSync(path.join(dir, `${stem}.json`), seconds, seconds);
  at("a", 1_700_000_000); at("b", 1_700_000_100);
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "ocr");
  assert.deepEqual((await run(root)).result, { ok: true });
  assert.deepEqual(lastEngine().reads, ["TEXT:z"]);
  assert.equal(fakeDb.getSpeciesMode(5, root, "Carissa_spinarum"), null); // no mode asked, none stored

  // The Gemini result (no engine named) is the newest now.
  fs.rmSync(path.join(dir, "c.json"));
  at("a", 1_700_000_200);
  assert.equal(await invoke("species-mode", root, "Carissa_spinarum"), "gemini");
  assert.deepEqual((await run(root)).result, { error: "No Gemini API key set. Add it in Settings." });
});

test("pending-images counts for the mode asked for", async () => {
  const { root, dir } = makeSpecies({ "a.jpg": "BLANK", "b.jpg": "TEXT:x", "c.jpg": "TEXT:y" }, ["c"]);
  main.markNoText(dir, "a.jpg");
  assert.equal(await invoke("pending-images", root, "Carissa_spinarum"), 2);
  assert.equal(await invoke("pending-images", root, "Carissa_spinarum", { mode: "gemini" }), 2);
  assert.equal(await invoke("pending-images", root, "Carissa_spinarum", { mode: "ocr" }), 1);
  assert.equal(await invoke("pending-images", root, "Carissa_spinarum", { mode: "nope" }), 0);
  assert.equal(await invoke("pending-images", root, "../Carissa_spinarum", { mode: "ocr" }), 0);
});

test("adding an image again takes it off the no-text list", async () => {
  const { root, dir } = makeSpecies({ "a.jpg": "BLANK", "b.jpg": "BLANK" });
  main.markNoText(dir, "a.jpg");
  main.markNoText(dir, "b.jpg");
  const src = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "iris-ocr-src-")), "a.jpg");
  roots.push(path.dirname(src));
  fs.writeFileSync(src, "TEXT:rescanned");
  const res = JSON.parse(JSON.stringify(await invoke("copy-images-to-pics", root, "Carissa_spinarum", [src])));
  assert.deepEqual(res, { ok: true, copied: ["a.jpg"], skipped: [] });
  assert.deepEqual(Array.from(main.readNoText(dir)), ["b.jpg"]);
  const { events: evs } = await run(root, { mode: "ocr" });
  assert.deepEqual(lastEngine().reads, ["TEXT:rescanned"]);
  assert.equal(evs.find(e => e.event === "done").succeeded, 1);
});
