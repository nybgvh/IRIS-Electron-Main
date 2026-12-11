const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const db = require("./database");
const imageNormalize = require("./image-normalize");
const gbif = require("./gbif-service");
const { _sniffImage: sniffImage } = gbif;

// The first bytes of each format, padded to the 12 bytes the sniff needs.
const pad = (bytes, n = 16) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(Math.max(0, n - bytes.length))]);
const JPEG    = pad([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG     = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const GIF87   = pad([...Buffer.from("GIF87a"), 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const GIF89   = pad([...Buffer.from("GIF89a"), 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
const WEBP    = pad([...Buffer.from("RIFF"), 0x24, 0x00, 0x00, 0x00, ...Buffer.from("WEBPVP8 ")]);
const TIFF_LE = pad([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
const TIFF_BE = pad([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
const HTML    = Buffer.from("<!DOCTYPE html><html><head><title>Request Rejected</title></head></html>");

test("sniffImage names the real format of each supported image", () => {
  assert.deepEqual(sniffImage(JPEG),    { ext: ".jpg",  mime: "image/jpeg" });
  assert.deepEqual(sniffImage(PNG),     { ext: ".png",  mime: "image/png" });
  assert.deepEqual(sniffImage(GIF87),   { ext: ".gif",  mime: "image/gif" });
  assert.deepEqual(sniffImage(GIF89),   { ext: ".gif",  mime: "image/gif" });
  assert.deepEqual(sniffImage(WEBP),    { ext: ".webp", mime: "image/webp" });
  assert.deepEqual(sniffImage(TIFF_LE), { ext: ".tif",  mime: "image/tiff" });
  assert.deepEqual(sniffImage(TIFF_BE), { ext: ".tif",  mime: "image/tiff" });
});

test("sniffImage rejects HTML pages, other data and buffers that are too short", () => {
  assert.equal(sniffImage(HTML), null);
  assert.equal(sniffImage(Buffer.from('{"error":"blocked"}')), null);
  assert.equal(sniffImage(pad([...Buffer.from("RIFF"), 0x24, 0, 0, 0, ...Buffer.from("WAVEfmt ")])), null);
  assert.equal(sniffImage(pad([0x49, 0x49, 0x2b, 0x00])), null); // BigTIFF, as before
  assert.equal(sniffImage(Buffer.alloc(16)), null);
  // Fewer than 12 bytes is never an image, even with a valid signature.
  assert.equal(sniffImage(JPEG.subarray(0, 11)), null);
  assert.equal(sniffImage(PNG.subarray(0, 4)), null);
  assert.equal(sniffImage(Buffer.alloc(0)), null);
  assert.equal(sniffImage(null), null);
  assert.equal(sniffImage(undefined), null);
});

// ── saveImport ────────────────────────────────────────────────────────────────

const user = { id: 3 };
let userData;

test.before(async () => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "iris-gbif-db-"));
  await db.init(userData);
});
test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

// Stands in for api.gbif.org. Each test gets its own output folder.
async function withLibrary(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-gbif-root-"));
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const body = /\/dataset\//.test(url)
      ? { title: "Test herbarium", doi: "10.0000/test", citation: { text: "Test herbarium (2026)." } }
      : { key: 1, datasetKey: "ds-1", scientificName: "Quercus alba L.",
          media: [{ type: "StillImage", identifier: "https://example.org/image" }] };
    return { ok: true, status: 200, json: async () => body };
  };
  try { await fn(root, calls); }
  finally {
    globalThis.fetch = realFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const gbifFiles = root => {
  const dir = path.join(root, "_gbif");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

for (const [label, bytes, name] of [
  ["JPEG", JPEG, "GBIF_101.jpg"], ["PNG", PNG, "GBIF_101.png"],
  ["WebP", WEBP, "GBIF_101.webp"], ["GIF", GIF89, "GBIF_101.gif"],
]) {
  test(`saveImport keeps ${label} bytes as they are, under their real extension`, () => withLibrary(async root => {
    const row = await gbif.saveImport(user, root, "101", "data:image/x;base64," + bytes.toString("base64"));
    assert.equal(row.imported, true);
    assert.equal(row.file_path, path.join(root, "_gbif", name));
    assert.deepEqual(gbifFiles(root), [name]);
    assert.deepEqual(fs.readFileSync(row.file_path), bytes);
    assert.equal(db.findGbifByGbifId(user.id, root, "101").file_path, row.file_path);
  }));
}

test("an HTML page or a too-short download is rejected as before, with no file and no row", () => withLibrary(async (root, calls) => {
  await assert.rejects(gbif.saveImport(user, root, "104", HTML),
    /The download for GBIF 104 was not a valid image — the host likely blocked it\./);
  await assert.rejects(gbif.saveImport(user, root, "104", JPEG.subarray(0, 8)),
    /was not a valid image/);
  assert.deepEqual(gbifFiles(root), []);
  assert.equal(db.findGbifByGbifId(user.id, root, "104"), null);
  assert.deepEqual(calls, []);
}));

test("an occurrence already in the library is not saved again", () => withLibrary(async root => {
  const first = await gbif.saveImport(user, root, "105", PNG);
  const again = await gbif.saveImport(user, root, "105", JPEG);
  assert.equal(again.duplicate, true);
  assert.equal(again.id, first.id);
  assert.deepEqual(gbifFiles(root), ["GBIF_105.png"]);
  assert.deepEqual(fs.readFileSync(first.file_path), PNG);
}));

test("an old row named .jpg still counts as imported and keeps its file", () => withLibrary(async root => {
  // Before the real extension was kept, every file was GBIF_<id>.jpg, whatever its bytes.
  const oldPath = path.join(root, "_gbif", "GBIF_106.jpg");
  fs.mkdirSync(path.dirname(oldPath), { recursive: true });
  fs.writeFileSync(oldPath, PNG);
  const old = db.createGbifSource({ user_id: user.id, root_dir: root, gbif_id: "106", file_path: oldPath });
  const again = await gbif.saveImport(user, root, "106", WEBP);
  assert.equal(again.duplicate, true);
  assert.equal(again.file_path, oldPath);
  assert.deepEqual(gbifFiles(root), ["GBIF_106.jpg"]);
  assert.deepEqual(fs.readFileSync(oldPath), PNG);
  assert.equal(gbif.list(user, root).find(r => r.id === old.id).file_path, oldPath);
  gbif.remove(user, old.id);
  assert.deepEqual(gbifFiles(root), []);
}));

test("a row kept only as a citation can be imported again and keeps its citation", () => withLibrary(async root => {
  const first = await gbif.saveImport(user, root, "111", PNG);
  // Its image went into a species project, then Remove deleted the library file.
  fs.mkdirSync(path.join(root, "Quercus_alba", "pics"), { recursive: true });
  fs.writeFileSync(path.join(root, "Quercus_alba", "pics", "GBIF_111.png"), PNG);
  db.upsertSpecies({ userId: user.id, name: "Quercus_alba", displayName: "Quercus alba", rootDir: root, specimenCount: 0, hasSummary: false });
  db.linkGbifToSpecies(user.id, root, first.id, "Quercus_alba", "GBIF_111.png");
  gbif.setHidden(user, root, [first.id], true);
  assert.equal(gbif.remove(user, first.id).kept, true);
  assert.deepEqual(gbifFiles(root), []);

  const searched = async () => {
    const stub = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ count: 1, endOfRecords: true,
      results: [{ key: 111, media: [{ type: "StillImage", identifier: "https://example.org/image" }] }] }) });
    try { return (await gbif.enumerateSearch(user, root, "https://www.gbif.org/occurrence/gallery?q=x")).occurrences[0]; }
    finally { globalThis.fetch = stub; }
  };
  assert.equal((await gbif.getOccurrence(user, root, "111")).duplicate, false);
  assert.equal((await searched()).already_imported, false);

  const again = await gbif.saveImport(user, root, "111", JPEG);
  assert.equal(again.imported, true);
  assert.ok(!again.duplicate);
  assert.equal(again.id, first.id);
  assert.equal(again.citation, first.citation);
  assert.equal(again.file_path, path.join(root, "_gbif", "GBIF_111.jpg"));
  assert.deepEqual(fs.readFileSync(again.file_path), JPEG);
  assert.equal((await gbif.getOccurrence(user, root, "111")).duplicate, true);
  assert.equal((await searched()).already_imported, true);
  assert.equal((await gbif.saveImport(user, root, "111", PNG)).duplicate, true);
  assert.deepEqual(gbifFiles(root), ["GBIF_111.jpg"]);

  // Once the species is forgotten, the row is back in the selection.
  db.unlinkGbifSpecies(user.id, root, "Quercus_alba");
  const [row] = gbif.list(user, root);
  assert.deepEqual([row.id, row.hidden, row.species, row.file_path], [first.id, false, [], again.file_path]);
}));

test("a row whose library file was deleted outside the app can be imported again", () => withLibrary(async root => {
  const first = await gbif.saveImport(user, root, "112", PNG);
  gbif.setHidden(user, root, [first.id], true);
  db.setGbifUnusable(user.id, [first.id], true); // as if a species project had left it out
  fs.unlinkSync(first.file_path); // deleted in Finder or Explorer
  assert.equal(gbif.list(user, root)[0].usable, false);

  const searched = async () => {
    const stub = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ count: 1, endOfRecords: true,
      results: [{ key: 112, media: [{ type: "StillImage", identifier: "https://example.org/image" }] }] }) });
    try { return (await gbif.enumerateSearch(user, root, "https://www.gbif.org/occurrence/gallery?q=x")).occurrences[0]; }
    finally { globalThis.fetch = stub; }
  };
  assert.equal((await gbif.getOccurrence(user, root, "112")).duplicate, false);
  assert.equal((await searched()).already_imported, false);

  const again = await gbif.saveImport(user, root, "112", JPEG);
  assert.equal(again.imported, true);
  assert.equal(again.id, first.id);
  assert.equal(again.citation, first.citation);
  assert.equal(again.file_path, path.join(root, "_gbif", "GBIF_112.jpg"));
  assert.deepEqual(fs.readFileSync(again.file_path), JPEG);
  const [row] = gbif.list(user, root);
  assert.deepEqual([row.id, row.usable, row.hidden, row.species], [first.id, true, false, []]);
  assert.equal((await gbif.saveImport(user, root, "112", PNG)).duplicate, true);
  assert.deepEqual(gbifFiles(root), ["GBIF_112.jpg"]);
}));

test("a library file that is only unavailable, or outside the library folder, still counts as imported", () => withLibrary(async root => {
  const away = await gbif.saveImport(user, root, "113", PNG);
  const stillImported = async () => {
    assert.equal((await gbif.getOccurrence(user, root, "113")).duplicate, true);
    assert.equal((await gbif.saveImport(user, root, "113", JPEG)).duplicate, true);
    assert.equal(db.getGbifSource(user.id, away.id).file_path, away.file_path);
  };
  const library = path.join(root, "_gbif"), moved = `${root}-away`;
  // The drive or share that holds the output folder is disconnected.
  fs.renameSync(root, moved);
  try {
    await stillImported();
    assert.equal(fs.existsSync(root), false);
  } finally { fs.renameSync(moved, root); }
  // It leaves its mount point behind as an empty folder.
  fs.renameSync(root, moved);
  fs.mkdirSync(root);
  try {
    await stillImported();
    assert.deepEqual(fs.readdirSync(root), []);
  } finally { fs.rmdirSync(root); fs.renameSync(moved, root); }
  // The library folder is a link to a folder that is not there (links need
  // extra rights on Windows).
  if (process.platform !== "win32") {
    fs.renameSync(library, `${library}-target`);
    fs.symlinkSync(`${library}-target-gone`, library, "dir");
    try { await stillImported(); }
    finally { fs.unlinkSync(library); fs.renameSync(`${library}-target`, library); }
  }
  assert.deepEqual(gbifFiles(root), ["GBIF_113.png"]);
  // A row naming a file outside the library folder is never written again.
  const outside = db.createGbifSource({ user_id: user.id, root_dir: root, gbif_id: "114", file_path: path.join(root, "elsewhere.jpg") });
  assert.equal((await gbif.getOccurrence(user, root, "114")).duplicate, true);
  assert.equal((await gbif.saveImport(user, root, "114", JPEG)).duplicate, true);
  assert.equal(db.getGbifSource(user.id, outside.id).file_path, path.join(root, "elsewhere.jpg"));
}));

test("rows whose whole library folder was deleted outside the app can be imported again", () => withLibrary(async root => {
  const first = await gbif.saveImport(user, root, "115", PNG);
  fs.mkdirSync(path.join(root, "Quercus_alba", "pics"), { recursive: true }); // the output folder holds a species
  fs.rmSync(path.join(root, "_gbif"), { recursive: true }); // deleted in Finder or Explorer
  assert.equal((await gbif.getOccurrence(user, root, "115")).duplicate, false);
  const again = await gbif.saveImport(user, root, "115", JPEG);
  assert.equal(again.imported, true);
  assert.equal(again.id, first.id);
  assert.equal(again.citation, first.citation);
  assert.equal(again.file_path, path.join(root, "_gbif", "GBIF_115.jpg"));
  assert.deepEqual(gbifFiles(root), ["GBIF_115.jpg"]);
}));

// A real 3 x 2 TIFF; UTIF writes big-endian files.
function tinyTiff() {
  const UTIF = require("utif2");
  const rgba = new Uint8Array(3 * 2 * 4).fill(200);
  return Buffer.from(UTIF.encodeImage(rgba, 3, 2));
}

// encodeJpeg needs Electron's nativeImage, so tests swap in a stand-in.
async function withEncoder(encode, fn) {
  const real = imageNormalize.encodeJpeg;
  imageNormalize.encodeJpeg = encode;
  try { await fn(); } finally { imageNormalize.encodeJpeg = real; }
}

test("saveImport converts TIFF to JPEG and saves it as .jpg", () => withLibrary(async root => {
  const tiff = tinyTiff();
  assert.deepEqual(sniffImage(tiff), { ext: ".tif", mime: "image/tiff" });
  let decoded = null;
  await withEncoder(d => { decoded = d; return JPEG; }, async () => {
    const row = await gbif.saveImport(user, root, "102", tiff);
    assert.equal(row.file_path, path.join(root, "_gbif", "GBIF_102.jpg"));
    assert.deepEqual(fs.readFileSync(row.file_path), JPEG);
  });
  assert.equal(decoded.width, 3);
  assert.equal(decoded.height, 2);
  assert.equal(decoded.bgra.length, 3 * 2 * 4);
  assert.deepEqual(gbifFiles(root), ["GBIF_102.jpg"]);
}));

test("a TIFF that cannot be converted is rejected with no file and no row", () => withLibrary(async (root, calls) => {
  await withEncoder(() => { throw new Error("encoder broke"); }, async () => {
    await assert.rejects(gbif.saveImport(user, root, "103", tinyTiff()),
      /The TIFF image for GBIF 103 could not be converted to JPEG \(encoder broke\)\. Nothing was saved\./);
  });
  // A TIFF whose data cannot be decoded is rejected the same way.
  await assert.rejects(gbif.saveImport(user, root, "103", TIFF_LE),
    /The TIFF image for GBIF 103 could not be converted to JPEG/);
  assert.deepEqual(gbifFiles(root), []);
  assert.equal(db.findGbifByGbifId(user.id, root, "103"), null);
  assert.deepEqual(calls, []);
}));

test("two imports of the same occurrence at once save one file and one row", () => withLibrary(async root => {
  const rows = await Promise.all([gbif.saveImport(user, root, "107", PNG), gbif.saveImport(user, root, "107", PNG)]);
  assert.equal(rows.filter(r => r.imported).length, 1);
  assert.equal(rows.filter(r => r.duplicate).length, 1);
  assert.equal(rows[0].id, rows[1].id);
  assert.deepEqual(gbifFiles(root), ["GBIF_107.png"]);
  assert.equal(gbif.list(user, root).length, 1);
}));

// Replaces fs[name] while fn runs.
async function withFsStub(name, stub, fn) {
  const real = fs[name];
  fs[name] = function (...args) { return stub.call(this, real, ...args); };
  try { await fn(); } finally { fs[name] = real; }
}
const diskFull = () => Object.assign(new Error("disk full"), { code: "ENOSPC" });

test("a write that fails halfway leaves no file, no temporary file and no row", () => withLibrary(async root => {
  await withFsStub("writeFileSync", function (real, target, data, ...rest) {
    if (!String(target).endsWith(".part")) return real.call(this, target, data, ...rest);
    real.call(this, target, data.subarray(0, 4), ...rest);
    throw diskFull();
  }, async () => {
    await assert.rejects(gbif.saveImport(user, root, "108", PNG), /disk full/);
  });
  assert.deepEqual(gbifFiles(root), []);
  assert.equal(db.findGbifByGbifId(user.id, root, "108"), null);
}));

test("a failed rename leaves no file, no temporary file and no row", () => withLibrary(async root => {
  await withFsStub("renameSync", () => { throw diskFull(); }, async () => {
    await assert.rejects(gbif.saveImport(user, root, "109", PNG), /disk full/);
  });
  assert.deepEqual(gbifFiles(root), []);
  assert.equal(db.findGbifByGbifId(user.id, root, "109"), null);
}));

test("the file is complete under its final name before the row exists", () => withLibrary(async root => {
  const finalPath = path.join(root, "_gbif", "GBIF_110.png");
  const create = db.createGbifSource;
  let seen = null;
  db.createGbifSource = rec => {
    seen = { files: gbifFiles(root), bytes: fs.readFileSync(finalPath), filePath: rec.file_path };
    return create(rec);
  };
  try { await gbif.saveImport(user, root, "110", PNG); }
  finally { db.createGbifSource = create; }
  assert.deepEqual(seen, { files: ["GBIF_110.png"], bytes: PNG, filePath: finalPath });
}));
