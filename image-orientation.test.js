const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { readExifOrientation, rotateBgra, uprightImage } = require("./image-normalize");

// ── Hand-built JPEG and TIFF bytes ────────────────────────────────────────────

const SHORT = 3, LONG = 4, ASCII = 2, RATIONAL = 5;
const ORIENTATION = 0x0112;

// A TIFF structure with the given IFDs (each a list of [tag, type, count, value]),
// chained IFD0 → IFD1 → … A SHORT value sits in the first two value bytes.
function tiff(ifds, le) {
  const w16 = v => (le ? [v & 0xff, v >> 8] : [v >> 8, v & 0xff]);
  const w32 = v => (le ? [...w16(v & 0xffff), ...w16(v >>> 16)] : [...w16(v >>> 16), ...w16(v & 0xffff)]);
  const out = [...(le ? [0x49, 0x49] : [0x4d, 0x4d]), ...w16(42), ...w32(8)];
  ifds.forEach((entries, k) => {
    out.push(...w16(entries.length));
    for (const [tag, type, count, value] of entries) {
      out.push(...w16(tag), ...w16(type), ...w32(count), ...(type === SHORT ? [...w16(value), 0, 0] : w32(value)));
    }
    out.push(...w32(k + 1 < ifds.length ? out.length + 4 : 0));
  });
  return Buffer.from(out);
}

const segment = (marker, body) =>
  Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
const exif = tiffBytes => segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiffBytes]));
const jfif = () => segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "binary"));
const xmp = () => segment(0xe1, Buffer.from("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>", "binary"));
const scan = () => Buffer.concat([segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0x34, 0xff, 0xd9])]);
const jpeg = (...segments) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, scan()]);
const withOrientation = (value, le) => jpeg(exif(tiff([[[ORIENTATION, SHORT, 1, value]]], le)));

// ── readExifOrientation ───────────────────────────────────────────────────────

test("reads orientation 1, 3, 6 and 8 in both byte orders", () => {
  for (const le of [false, true]) {
    for (const value of [1, 3, 6, 8]) {
      assert.equal(readExifOrientation(withOrientation(value, le)), value, `${le ? "II" : "MM"} ${value}`);
    }
  }
});

test("finds the tag after other entries and after JFIF and XMP segments", () => {
  for (const le of [false, true]) {
    const ifd0 = [
      [0x010f, ASCII, 4, 0x43616e00],      // Make "Can" (inline)
      [0x0110, ASCII, 4, 0x58310000],      // Model "X1" (inline)
      [ORIENTATION, SHORT, 1, 6],
      [0x011a, RATIONAL, 1, 0x00000100],   // XResolution (offset, never followed)
    ];
    const buf = jpeg(jfif(), xmp(), exif(tiff([ifd0], le)));
    assert.equal(readExifOrientation(buf), 6, le ? "II" : "MM");
  }
});

test("uses IFD0 only: a thumbnail's orientation in IFD1 is ignored", () => {
  const buf = jpeg(exif(tiff([[[0x010f, ASCII, 4, 0x43616e00]], [[ORIENTATION, SHORT, 1, 8]]], true)));
  assert.equal(readExifOrientation(buf), 1);
});

test("handles fill bytes before a marker", () => {
  const app1 = exif(tiff([[[ORIENTATION, SHORT, 1, 3]]], false));
  const buf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xff]), app1, scan()]);
  assert.equal(readExifOrientation(buf), 3);
});

test("a JPEG without EXIF, a PNG and non-JPEG input give 1", () => {
  assert.equal(readExifOrientation(jpeg(jfif())), 1);
  assert.equal(readExifOrientation(jpeg(jfif(), xmp())), 1);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  assert.equal(readExifOrientation(png), 1);
  // A PNG carrying the same EXIF block in an eXIf chunk is still not read (JPEG only).
  assert.equal(readExifOrientation(Buffer.concat([png, tiff([[[ORIENTATION, SHORT, 1, 6]]], false)])), 1);
  for (const input of [undefined, null, "", "\xff\xd8\xff\xe1", 42, {}, [0xff, 0xd8], Buffer.alloc(0), Buffer.from([0xff, 0xd8])]) {
    assert.equal(readExifOrientation(input), 1, JSON.stringify(input));
  }
});

test("a plain Uint8Array works like a Buffer", () => {
  assert.equal(readExifOrientation(new Uint8Array(withOrientation(8, true))), 8);
});

test("values out of range, wrong types and counts give 1", () => {
  for (const value of [0, 9, 0xffff]) assert.equal(readExifOrientation(withOrientation(value, true)), 1, `value ${value}`);
  assert.equal(readExifOrientation(jpeg(exif(tiff([[[ORIENTATION, LONG, 1, 6]]], false)))), 1);
  assert.equal(readExifOrientation(jpeg(exif(tiff([[[ORIENTATION, SHORT, 2, 6]]], false)))), 1);
});

test("a malformed TIFF header gives 1", () => {
  const good = tiff([[[ORIENTATION, SHORT, 1, 6]]], false);
  const variant = (at, bytes) => { const t = Buffer.from(good); t.set(bytes, at); return jpeg(exif(t)); };
  assert.equal(readExifOrientation(variant(0, [0x49, 0x4d])), 1);       // mixed byte order
  assert.equal(readExifOrientation(variant(2, [0x00, 0x2b])), 1);       // magic 43, not 42
  assert.equal(readExifOrientation(variant(4, [0, 0, 0, 4])), 1);       // IFD0 inside the header
  assert.equal(readExifOrientation(variant(4, [0, 0, 0x10, 0])), 1);    // IFD0 past the segment
  assert.equal(readExifOrientation(variant(4, [0xff, 0xff, 0xff, 0xff])), 1);
  const makeOnly = jpeg(exif(tiff([[[0x010f, ASCII, 4, 0x43616e00]]], false)));
  makeOnly.writeUInt16BE(5, 2 + 4 + 6 + 8);                             // 5 entries, room for 1
  assert.equal(readExifOrientation(makeOnly), 1);
});

test("truncated data gives 1 and never throws", () => {
  const head = Buffer.concat([Buffer.from([0xff, 0xd8]), jfif()]);
  const app1 = exif(tiff([[[0x010f, ASCII, 4, 0x43616e00], [ORIENTATION, SHORT, 1, 6]]], true));
  const buf = Buffer.concat([head, app1, scan()]);
  for (let n = 0; n <= buf.length; n++) {
    const expected = n >= head.length + app1.length ? 6 : 1;
    assert.equal(readExifOrientation(buf.subarray(0, n)), expected, `first ${n} bytes`);
  }
  // The segment now ends just before the Orientation value; the bytes after it
  // (still in the file) must not be read as part of the entry.
  const cut = Buffer.from(buf);
  cut.writeUInt16BE(app1.length - 2 - 8, head.length + 2);
  assert.equal(readExifOrientation(cut), 1);
  // A segment length that runs past the end, and lengths below 2.
  const long = jpeg(exif(tiff([[[ORIENTATION, SHORT, 1, 6]]], false)));
  long.writeUInt16BE(0xfff0, 4);
  assert.equal(readExifOrientation(long), 1);
  for (const len of [0, 1]) {
    const bad = Buffer.from(long); bad.writeUInt16BE(len, 4);
    assert.equal(readExifOrientation(bad), 1);
  }
  // An APP1 segment too short to hold "Exif\0\0" plus a TIFF header.
  assert.equal(readExifOrientation(jpeg(segment(0xe1, Buffer.from("Exif\0\0MM\0*", "binary")))), 1);
});

test("EXIF after the image data is not read", () => {
  const late = Buffer.concat([Buffer.from([0xff, 0xd8]), scan().subarray(0, -2), exif(tiff([[[ORIENTATION, SHORT, 1, 6]]], false))]);
  assert.equal(readExifOrientation(late), 1);
});

// ── rotateBgra ────────────────────────────────────────────────────────────────

// A 2 x 3 bitmap (2 wide, 3 tall) whose pixels are a..f:
//   a b
//   c d
//   e f
const LABELS = "abcdef";
const px = label => { const i = LABELS.indexOf(label); return [i, 10 + i, 20 + i, 255]; };
const bitmap = rows => Buffer.from(rows.flatMap(row => [...row].flatMap(px)));
const STORED = ["ab", "cd", "ef"];

// What a viewer shows for each orientation of STORED.
const UPRIGHT = {
  1: ["ab", "cd", "ef"],
  2: ["ba", "dc", "fe"],     // mirrored left-right
  3: ["fe", "dc", "ba"],     // turned 180°
  4: ["ef", "cd", "ab"],     // mirrored top-bottom
  5: ["ace", "bdf"],         // mirrored along the main diagonal
  6: ["eca", "fdb"],         // turned 90° clockwise
  7: ["fdb", "eca"],         // mirrored along the other diagonal
  8: ["bdf", "ace"],         // turned 90° counterclockwise
};

test("rotateBgra puts every pixel where a viewer shows it, for all eight orientations", () => {
  for (const [orientation, rows] of Object.entries(UPRIGHT)) {
    const out = rotateBgra(bitmap(STORED), 2, 3, Number(orientation));
    assert.deepEqual({ width: out.width, height: out.height }, { width: rows[0].length, height: rows.length }, `orientation ${orientation}`);
    assert.deepEqual([...out.data], [...bitmap(rows)], `orientation ${orientation}`);
  }
});

test("rotateBgra returns the input itself for orientation 1 and unknown values", () => {
  const input = bitmap(STORED);
  for (const orientation of [1, 0, 9, 2.5, undefined]) {
    const out = rotateBgra(input, 2, 3, orientation);
    assert.equal(out.data, input);
    assert.deepEqual([out.width, out.height], [2, 3]);
  }
});

test("rotateBgra reads a bitmap that does not start on a 4-byte boundary", () => {
  const backing = Buffer.alloc(1 + 24);
  bitmap(STORED).copy(backing, 1);
  const input = backing.subarray(1);
  assert.notEqual(input.byteOffset % 4, 0);
  assert.deepEqual([...rotateBgra(input, 2, 3, 6).data], [...bitmap(UPRIGHT[6])]);
});

test("rotateBgra rejects a bitmap of the wrong size", () => {
  assert.throws(() => rotateBgra(Buffer.alloc(20), 2, 3, 6), RangeError);
});

test("rotateBgra: 6 and 8 undo each other, 3 twice and every mirror twice give the original", () => {
  const w = 5, h = 4;
  const input = Buffer.from(Array.from({ length: w * h * 4 }, (_, i) => (i * 37) & 0xff));
  const twice = (a, b) => {
    const first = rotateBgra(input, w, h, a);
    return rotateBgra(first.data, first.width, first.height, b);
  };
  for (const [a, b] of [[6, 8], [8, 6], [3, 3], [2, 2], [4, 4], [5, 5], [7, 7]]) {
    const out = twice(a, b);
    assert.deepEqual([out.width, out.height], [w, h], `${a} then ${b}`);
    assert.ok(out.data.equals(input), `${a} then ${b}`);
  }
});

// ── uprightImage and prepareImage ─────────────────────────────────────────────

test("without Electron's nativeImage, uprightImage returns null and prepareImage sends the bytes as they are", () => {
  const bytes = withOrientation(6, true);
  assert.equal(uprightImage(bytes), null);
  const { prepareImage } = require("./vouchervision-emulator/image");
  assert.deepEqual(prepareImage(bytes, "image/jpeg"), { data: bytes, mimeType: "image/jpeg", width: 0, height: 0, resized: false });
});

// A stand-in for nativeImage: createFromBuffer "decodes" every input to the
// STORED pixels (or to `size`), ignoring EXIF as the real one does.
function fakeNativeImage({ size = { width: 2, height: 3 }, decode = "ok", rebuild = "ok" } = {}) {
  const made = [];
  const image = (data, width, height, from) => {
    const img = {
      from, data, width, height,
      isEmpty: () => width * height === 0,
      getSize: () => ({ width, height }),
      toBitmap: () => (data ? Buffer.from(data) : Buffer.alloc(width * height * 4)),
      resize: ({ width: w, height: h, quality }) => image(null, w, h, { resizedFrom: img, quality }),
      toJPEG: quality => Buffer.from(JSON.stringify({ image: made.indexOf(img), quality })),
      toPNG: () => Buffer.from(JSON.stringify({ image: made.indexOf(img), png: true })),
    };
    made.push(img);
    return img;
  };
  return {
    made,
    createFromBuffer: () => {
      if (decode === "throw") throw new Error("bad image");
      if (decode === "empty") return image(Buffer.alloc(0), 0, 0, "buffer");
      const data = size.width === 2 && size.height === 3 ? bitmap(STORED) : null; // null: zeros, made on toBitmap()
      return image(data, size.width, size.height, "buffer");
    },
    createFromBitmap: (data, { width, height }) => {
      if (rebuild === "throw") throw new Error("bad bitmap");
      return rebuild === "empty" ? image(Buffer.alloc(0), 0, 0, "bitmap") : image(data, width, height, "bitmap");
    },
  };
}

// Loads image-normalize.js and the emulator's image.js with `nativeImage` in place of Electron's.
function loadWith(nativeImage) {
  const load = (file, modules) => {
    const context = vm.createContext({
      console, Buffer, Uint8Array, Uint32Array, module: { exports: {} },
      require: name => (name === "electron" ? { nativeImage } : modules[name] || require(name)),
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, file), "utf8"), context);
    return context.module.exports;
  };
  const normalize = load("image-normalize.js", {});
  const image = load("vouchervision-emulator/image.js", { "../image-normalize": normalize });
  const ocr = load("ocr-tesseract.js", { "./image-normalize": normalize });
  return { ...normalize, prepareImage: image.prepareImage, imageForOcr: ocr.imageForOcr };
}

test("uprightImage turns a rotated JPEG upright and leaves orientation 1 as decoded", () => {
  const native = fakeNativeImage();
  const { uprightImage: upright } = loadWith(native);

  const turned = upright(withOrientation(6, true));
  assert.equal(turned.rotated, true);
  assert.equal(turned.orientation, 6);
  assert.deepEqual(turned.image.getSize(), { width: 3, height: 2 });
  assert.deepEqual([...turned.image.toBitmap()], [...bitmap(UPRIGHT[6])]);

  for (const bytes of [withOrientation(1, false), jpeg(jfif())]) {
    const plain = upright(bytes);
    assert.equal(plain.rotated, false);
    assert.equal(plain.orientation, 1);
    assert.equal(plain.image.from, "buffer");
  }
});

test("uprightImage keeps its fallbacks", () => {
  const bytes = withOrientation(6, false);
  assert.equal(loadWith(fakeNativeImage({ decode: "throw" })).uprightImage(bytes), null);
  assert.equal(loadWith(fakeNativeImage({ decode: "empty" })).uprightImage(bytes), null);
  assert.equal(loadWith({}).uprightImage(bytes), null);
  // If the upright image cannot be built, the pixels stay as decoded.
  for (const rebuild of ["empty", "throw"]) {
    const out = loadWith(fakeNativeImage({ rebuild })).uprightImage(bytes);
    assert.equal(out.rotated, false);
    assert.equal(out.image.from, "buffer");
    assert.deepEqual(out.image.getSize(), { width: 2, height: 3 });
  }
});

test("prepareImage encodes orientation 1 as before and resizes rotated photos by their upright size", () => {
  // Orientation 1: the decoded image itself, no resize, JPEG quality 95.
  let native = fakeNativeImage();
  let out = loadWith(native).prepareImage(withOrientation(1, true), "image/jpeg");
  assert.deepEqual(JSON.parse(out.data), { image: 0, quality: 95 });
  assert.deepEqual([out.mimeType, out.width, out.height, out.resized], ["image/jpeg", 2, 3, false]);

  // Orientation 1 on a 4000 x 2000 photo: the decoded image itself is scaled, as before.
  native = fakeNativeImage({ size: { width: 4000, height: 2000 } });
  out = loadWith(native).prepareImage(withOrientation(1, true), "image/jpeg");
  assert.deepEqual([out.width, out.height, out.resized], [3224, 1612, true]);
  let sent = native.made[JSON.parse(out.data).image];
  assert.equal(sent.from.resizedFrom.from, "buffer");
  assert.deepEqual(sent.from.quality, "best");
  assert.equal(native.made.length, 2); // decoded, scaled: nothing turned

  // Orientation 6 on a sideways 2000 x 4000 photo: the size is worked out on the
  // upright 4000 x 2000 (under 5.2 MP), the stored decode is scaled with its
  // sides swapped, and only then turned.
  native = fakeNativeImage({ size: { width: 2000, height: 4000 } });
  out = loadWith(native).prepareImage(withOrientation(6, false), "image/jpeg");
  assert.equal(out.resized, true);
  assert.ok(out.width > out.height, `${out.width} x ${out.height}`);
  assert.ok(out.width * out.height <= 5200000);
  assert.deepEqual([out.width, out.height], [3224, 1612]);
  sent = native.made[JSON.parse(out.data).image];
  assert.equal(sent.from, "bitmap");
  assert.deepEqual(sent.getSize(), { width: 3224, height: 1612 });
  const shrunk = native.made.find((img) => img.from && img.from.resizedFrom);
  assert.equal(shrunk.from.resizedFrom.from, "buffer");
  assert.deepEqual(shrunk.from.resizedFrom.getSize(), { width: 2000, height: 4000 });
  assert.deepEqual(shrunk.getSize(), { width: 1612, height: 3224 });
  assert.equal(JSON.parse(out.data).quality, 95);

  // Small enough: no resize, in either orientation.
  native = fakeNativeImage({ size: { width: 1000, height: 2000 } });
  out = loadWith(native).prepareImage(withOrientation(6, false), "image/jpeg");
  assert.deepEqual([out.width, out.height, out.resized], [2000, 1000, false]);
  assert.equal(native.made.some((img) => img.from && img.from.resizedFrom), false);
});

test("imageForOcr sends PNG only for an image it turns or scales, and caps a rotated photo before turning it", () => {
  // A sideways 3000 x 6000 photo (18 MP), orientation 6.
  const native = fakeNativeImage({ size: { width: 3000, height: 6000 } });
  const out = JSON.parse(loadWith(native).imageForOcr(withOrientation(6, false)));
  assert.equal(out.png, true);
  const sent = native.made[out.image];
  assert.equal(sent.from, "bitmap");
  assert.deepEqual(sent.getSize(), { width: 5792, height: 2896 });
  const shrunk = native.made.find((img) => img.from && img.from.resizedFrom);
  assert.equal(shrunk.from.resizedFrom.from, "buffer");
  assert.deepEqual(shrunk.getSize(), { width: 2896, height: 5792 });

  // Orientation 1 under the cap: the bytes as they are, nothing re-encoded.
  const plain = fakeNativeImage({ size: { width: 2000, height: 1000 } });
  const decode = plain.createFromBuffer;
  plain.createFromBuffer = (b) => Object.assign(decode(b), { toPNG: () => assert.fail("re-encoded") });
  const bytes = withOrientation(1, true);
  assert.equal(loadWith(plain).imageForOcr(bytes), bytes);
  assert.equal(plain.made.length, 1);

  // Orientation 1 above the cap: the decoded image is scaled and sent as PNG.
  const large = fakeNativeImage({ size: { width: 6000, height: 3000 } });
  const page = JSON.parse(loadWith(large).imageForOcr(withOrientation(1, true)));
  assert.equal(page.png, true);
  const scaledPage = large.made[page.image];
  assert.equal(scaledPage.from.resizedFrom.from, "buffer");
  assert.deepEqual(scaledPage.getSize(), { width: 5792, height: 2896 });
  assert.equal(large.made.length, 2); // decoded, scaled: nothing turned
});

test("imageForOcr re-encodes an upright image whose EXIF tesseract.js would read as turned", () => {
  // tesseract.js turns the image by the first big-endian Orientation entry in
  // its first 500 bytes, in any IFD. Here IFD0 has none and the thumbnail's
  // IFD1 says 6, so readExifOrientation gives 1 while Tesseract would see 6.
  const thumbOnly = jpeg(exif(tiff([[[0x010f, ASCII, 4, 0x43616e00]], [[ORIENTATION, SHORT, 1, 6]]], false)));
  assert.equal(readExifOrientation(thumbOnly), 1);
  const native = fakeNativeImage({ size: { width: 2000, height: 1000 } });
  const out = loadWith(native).imageForOcr(thumbOnly);
  assert.notEqual(out, thumbOnly);
  assert.equal(JSON.parse(out).png, true);
  assert.equal(native.made[JSON.parse(out).image].from, "buffer"); // as decoded, not turned

  // Where Tesseract also sees 1 (the first entry says 1, or the tag is
  // little-endian), the bytes still go as they are.
  const firstSaysOne = jpeg(exif(tiff([[[ORIENTATION, SHORT, 1, 1]], [[ORIENTATION, SHORT, 1, 6]]], false)));
  const littleEndian = jpeg(exif(tiff([[[0x010f, ASCII, 4, 0x43616e00]], [[ORIENTATION, SHORT, 1, 6]]], true)));
  for (const bytes of [withOrientation(1, false), firstSaysOne, littleEndian]) {
    const plain = fakeNativeImage({ size: { width: 2000, height: 1000 } });
    const decode = plain.createFromBuffer;
    plain.createFromBuffer = (b) => Object.assign(decode(b), { toPNG: () => assert.fail("re-encoded") });
    assert.equal(loadWith(plain).imageForOcr(bytes), bytes);
  }
});
