const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Loads main.js with Electron stubbed out (as auth.test.js does) to reach its
// Red List prompt helpers.
function loadMain() {
  const context = vm.createContext({
    console, process, __dirname, module: { exports: {} },
    require(name) {
      if (name === "electron") return {
        app: { getPath: () => __dirname, whenReady: () => new Promise(() => {}), on() {} },
        ipcMain: { handle() {} },
      };
      if (name === "dotenv") return { config() {} };
      if (name.startsWith("./")) return {};
      return require(name);
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "main.js"), "utf8"), context);
  return {
    build: context.buildRedlistPrompt,
    get: expr => vm.runInContext(expr, context),
  };
}

const main = loadMain();
const exception = main.get("REDLIST_HABITAT_EXCEPTION");
const inference = main.get("REDLIST_HABITAT_INFERENCE");
const records = [
  { filename: "a.json", source_image: "a", locality: "Mt. Kenya, 2400 m", habitat: null },
  { filename: "b.json", source_image: "b", country: "Peru", ocr_text: "Moist forest" },
];
const recordsIn = prompt => JSON.parse(prompt.slice(prompt.indexOf("\nRecords:\n") + "\nRecords:\n".length));

test("habitat inference is on by default", () => {
  assert.equal(main.get("REDLIST_DEFAULTS.inferHabitat"), true);
});

test("with inference off the prompt has no inference text", () => {
  const prompt = main.build("Spanish", records, { inferHabitat: false });
  assert.doesNotMatch(prompt, /HABITAT INFERENCE|ONE exception|Inferred:/);
  assert.doesNotMatch(prompt, /\{(language|records|habitatException|habitatInference)\}/);
  assert.match(prompt, /Do not invent information\.\n\nCRITICAL CITATION RULE:/);
  assert.match(prompt, /\* IUCN Habitat Classification Scheme categories\n\necology:/);
  assert.match(prompt, /Write the entire output in Spanish\./);
  assert.deepEqual(recordsIn(prompt), records);
});

test("with inference on the prompt adds the exception and the inference block only", () => {
  const on  = main.build("English", records, { inferHabitat: true });
  const off = main.build("English", records, { inferHabitat: false });
  assert.ok(on.includes(`Do not invent information.${exception}\n\nCRITICAL CITATION RULE:`));
  assert.ok(on.includes(`* IUCN Habitat Classification Scheme categories\n${inference}\necology:`));
  assert.equal(on.split("HABITAT INFERENCE (habitat section only):").length, 2);
  assert.equal(on.replace(exception, "").replace(inference, ""), off);
  assert.deepEqual(recordsIn(on), records);
});

test("with inference on the Inferred: marker stays in English in any output language", () => {
  const es = main.build("Spanish", records, { inferHabitat: true });
  assert.match(es, /Write the entire output in Spanish\./);
  assert.match(es, /the word "Inferred:" must always be written exactly as "Inferred:" in English, regardless of the output language\./);
});

test("dollar sequences and slot names in the records or language stay literal", () => {
  const tricky = [
    { filename: "c.json", source_image: "c", locality: "$& $' $` $$ $1 $<x>", habitat: "{records} {language} {habitatInference}" },
    { filename: "d.json", source_image: "d", additionalText: "price $'5' and $&" },
  ];
  for (const inferHabitat of [true, false]) {
    const prompt = main.build("Fran$&ais {records}", tricky, { inferHabitat });
    assert.deepEqual(recordsIn(prompt), tricky);
    assert.match(prompt, /Write the entire output in Fran\$&ais \{records\}\./);
    assert.equal(prompt.split("HABITAT INFERENCE (habitat section only):").length, inferHabitat ? 2 : 1);
  }
});

test("records skip files that cannot be read or parsed and report each one", () => {
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-redlist-"));
  try {
    fs.writeFileSync(path.join(dir, "good.json"), JSON.stringify({ formatted_json: { country: "Peru" }, ocr: "text" }));
    fs.writeFileSync(path.join(dir, "broken.json"), "{ not json");
    fs.writeFileSync(path.join(dir, "null.json"), "null");
    fs.writeFileSync(path.join(dir, "_debug.json"), "{ not json");
    fs.writeFileSync(path.join(dir, "red_list_summary_rd.json"), "{ not json");
    const unreadable = [];
    const built = main.get("buildRedlistRecords")(dir, (f, reason) => unreadable.push([f, reason]));
    assert.deepEqual(Array.from(built, r => [r.filename, r.country, r.ocr_text]), [["good.json", "Peru", "text"]]);
    assert.deepEqual(unreadable.map(([f]) => f).sort(), ["broken.json", "null.json"]);
    for (const [, reason] of unreadable) assert.ok(typeof reason === "string" && reason.length > 0);
    // Without a callback the unreadable files are still left out.
    assert.equal(main.get("buildRedlistRecords")(dir).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("without OCR records the prompt is exactly the one used before OCR records existed", () => {
  // sha256 of the prompts that 539d539, before OCR records, built for these records.
  const crypto = require("node:crypto");
  const sha = s => crypto.createHash("sha256").update(s).digest("hex");
  assert.equal(sha(main.build("English", records, { inferHabitat: true })),
    "b6c6b6f3358c8e07c379c5d4941f361a069a4646b23bb0646dc40a0ad5f8fcfb");
  assert.equal(sha(main.build("English", records, { inferHabitat: false })),
    "25e0d3085b06928a39887c5283d8587cb16bbc05bafa99b444fb312781a7e0e1");
  assert.doesNotMatch(main.build("English", [], { inferHabitat: true }), /document_text|\{documentText\}/);
});

test("OCR records are tagged document_text, and only then does the prompt say what they are", () => {
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-redlist-"));
  try {
    fs.writeFileSync(path.join(dir, "sheet.json"), JSON.stringify({
      filename: "sheet.jpg", formatted_json: { country: "Kenya", locality: "Nairobi" }, ocr: "label text",
    }));
    fs.writeFileSync(path.join(dir, "flat.json"), JSON.stringify({ country: "Peru", transcription_engine: "gemini" }));
    fs.writeFileSync(path.join(dir, "page.json"), JSON.stringify({
      filename: "page.jpg", transcription_engine: "tesseract.js 7.0.0 (eng, LSTM)",
      ocr: "Carissa spinarum is a thorny evergreen shrub.", formatted_json: {},
    }));
    const built = main.get("buildRedlistRecords")(dir);
    const byFile = Object.fromEntries(Array.from(built, r => [r.filename, r]));
    const herbariumKeys = [
      "filename", "source_image", "scientificName", "country", "stateProvince", "locality",
      "decimalLatitude", "decimalLongitude", "inferredGPSConfidence", "habitat", "specimenDescription",
      "minimumElevationInMeters", "maximumElevationInMeters", "collectionDate", "additionalText", "ocr_text",
    ];
    assert.deepEqual(Object.keys(byFile["sheet.json"]), herbariumKeys);
    assert.deepEqual(Object.keys(byFile["flat.json"]), herbariumKeys);
    assert.deepEqual(Object.keys(byFile["page.json"]), ["record_type", ...herbariumKeys]);
    assert.equal(byFile["page.json"].record_type, "document_text");
    assert.equal(byFile["page.json"].ocr_text, "Carissa spinarum is a thorny evergreen shrub.");
    assert.equal(byFile["page.json"].country, null);

    const sentence = main.get("REDLIST_DOCUMENT_TEXT");
    for (const inferHabitat of [true, false]) {
      const prompt = main.build("Spanish", Array.from(built), { inferHabitat });
      assert.equal(prompt.split(sentence).length, 2);
      assert.ok(prompt.startsWith(`\nYou are extracting Red List assessment information from herbarium specimen OCR records.${sentence}\n\nLANGUAGE REQUIREMENT`));
      assert.match(sentence, /^\nRecords with "record_type": "document_text" are [^\n]*printed literature[^\n]*, not specimen labels\.$/);
      assert.deepEqual(recordsIn(prompt), JSON.parse(JSON.stringify(Array.from(built))));
      const herbariumOnly = main.build("Spanish", Array.from(built).filter(r => !r.record_type), { inferHabitat });
      assert.ok(!herbariumOnly.includes(sentence));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
