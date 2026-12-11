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
