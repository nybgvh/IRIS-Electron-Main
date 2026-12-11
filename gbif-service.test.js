const test = require("node:test");
const assert = require("node:assert/strict");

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
