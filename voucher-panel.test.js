const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// The voucher panel code of renderer.js, run on a small stand-in DOM. The
// stand-in window.api sends a scripted list of "voucher-event" messages, as
// main.js runVoucherNative does, and then returns { ok: true }.

// An element with only what the voucher panel code uses.
class El {
  constructor() {
    this.kids = []; this.parent = null; this.text = null; this.classes = new Set();
    this.disabled = false; this.style = {}; this.scrollTop = 0; this.scrollHeight = 0;
    this.listeners = {};
  }
  get className() { return [...this.classes].join(" "); }
  set className(v) { this.classes = new Set(v.split(" ").filter(Boolean)); }
  get classList() {
    const s = this.classes;
    return { add: c => s.add(c), remove: c => s.delete(c), contains: c => s.has(c) };
  }
  get textContent() { return this.text !== null ? this.text : this.kids.map(k => k.textContent).join(""); }
  set textContent(v) { this.kids = []; this.text = String(v); }
  appendChild(c) { this.text = null; c.parent = this; this.kids.push(c); return c; }
  remove() { if (this.parent) this.parent.kids = this.parent.kids.filter(k => k !== this); this.parent = null; }
  // Only the markup the voucher panel writes.
  set innerHTML(v) {
    this.kids = []; this.text = null;
    if (v === "") return;
    assert.equal(v, '<span class="voucher-busy"><span class="spinner"></span><span></span></span>');
    const busy = this.appendChild(new El());
    busy.className = "voucher-busy";
    busy.appendChild(new El()).className = "spinner";
    busy.appendChild(new El());
  }
  all() { return this.kids.flatMap(k => [k, ...k.all()]); }
  querySelector(sel) {
    const busy = this.all().find(n => n.classes.has("voucher-busy"));
    if (sel === ".voucher-busy > span:last-child") return busy ? busy.kids[busy.kids.length - 1] : null;
    if (sel === ".voucher-busy .spinner") return busy ? busy.all().find(n => n.classes.has("spinner")) || null : null;
    throw new Error(`unexpected selector ${sel}`);
  }
  addEventListener(type, fn) { this.listeners[type] = fn; }
}

// Loads the voucher panel code. Each run of runVoucherPipeline plays `script`:
// a list of messages to send, or "cancel" to click Cancel at that point.
function loadPanel() {
  const els = {};
  const document = {
    getElementById: id => (els[id] ||= new El()),
    createElement: () => new El(),
  };
  let listener = null, script = [];
  const api = {
    onVoucherEvent: cb => { listener = cb; },
    offVoucherEvent: () => { listener = null; },
    cancelPipeline: async () => ({ ok: true }),
    deleteSpecies: async () => ({ ok: true }),
    async runVoucherPipeline() {
      for (const step of script) {
        if (step === "cancel") await els["voucher-cancel-btn"].listeners.click();
        else listener(step);
      }
      return { ok: true };
    },
  };
  const src = fs.readFileSync(path.join(__dirname, "renderer.js"), "utf8");
  const from = src.indexOf("// ── Voucher pipeline");
  const to = src.indexOf("// ── Add images to an existing species");
  assert.ok(from >= 0 && to > from, "voucher panel code not found in renderer.js");
  const context = vm.createContext({
    document, console, window: { api },
    state: { species: [], filtered: [], active: null },
    leftoverNote: () => "", showWelcome() {}, renderSpeciesList() {}, updateStats() {},
  });
  vm.runInContext(src.slice(from, to), context);
  return async (steps, opts = {}) => {
    script = steps;
    await context.runVoucherPipeline("/root", "Quercus_alba", opts);
    const status = els["voucher-status-text"];
    return {
      title: els["voucher-title"].textContent,
      status: status.textContent,
      spinner: !!status.querySelector(".voucher-busy .spinner"),
      close: !els["voucher-close"].disabled,
      cancel: !els["voucher-cancel-btn"].disabled,
    };
  };
}

const start = { event: "progress", status: "start", message: "Preparing images…" };
const closed = code => ({ event: "closed", code });

test("a run that ends with a fatal or error event says it stopped", async () => {
  const run = loadPanel();
  const stopped = title => ({ title, status: "The run stopped. See the message above.", spinner: false, close: true, cancel: false });

  // OCR: Tesseract cannot start.
  assert.deepEqual(await run([start, { event: "fatal", message: "Could not start Tesseract: no eng data" }, closed(1)], { mode: "ocr" }),
    stopped("Could not read the text"));
  // OCR: every new image failed after progress was shown.
  assert.deepEqual(await run([start, { event: "progress", status: "warn", message: "p2.jpg: could not read the text", current: 2, total: 2 },
    { event: "error", message: "No text could be read in the new images (2 failed)." }, closed(1)], { mode: "ocr" }),
    stopped("Could not read the text"));
  // Gemini: the same, and a run with no images at all.
  assert.deepEqual(await run([start, { event: "progress", status: "warn", message: "p2.jpg: quota", current: 1, total: 1 },
    { event: "error", message: "No new specimens could be transcribed (1 failed)." }, closed(1)]),
    stopped("Could not process the images"));
  assert.deepEqual(await run([{ event: "fatal", message: "No images found in /root/Quercus_alba/pics" }, closed(1)]),
    stopped("Could not process the images"));
});

test("a finished run and a canceled run keep their own title", async () => {
  const run = loadPanel();
  assert.deepEqual(await run([start, { event: "progress", status: "processing", message: "p1.jpg", current: 1, total: 1 },
    { event: "done", succeeded: 1, failed: 0 }, closed(0)], { mode: "ocr" }),
    { title: "Processing complete ✓", status: "Ready to summarize", spinner: false, close: true, cancel: false });

  // Main can still send a fatal event after Cancel, for example while it
  // prepares the images.
  const out = await run([start, "cancel", { event: "fatal", message: "No usable images after processing." }, closed(1)], { mode: "ocr" });
  assert.equal(out.title, "Reading text — Quercus alba");
  assert.deepEqual([out.spinner, out.close, out.cancel], [false, true, false]);
});
