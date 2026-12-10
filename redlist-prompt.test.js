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
const recordsIn = prompt => JSON.parse(prompt.slice(prompt.indexOf("\nRecords:\n") + "\nRecords:\n".length));

test("dollar sequences and slot names in the records or language stay literal", () => {
  const tricky = [
    { filename: "c.json", source_image: "c", locality: "$& $' $` $$ $1 $<x>", habitat: "{records} {language}" },
    { filename: "d.json", source_image: "d", additionalText: "price $'5' and $&" },
  ];
  const prompt = main.build("Fran$&ais {records}", tricky);
  assert.deepEqual(recordsIn(prompt), tricky);
  assert.match(prompt, /Write the entire output in Fran\$&ais \{records\}\./);
});
