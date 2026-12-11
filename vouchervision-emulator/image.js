/*
 * Image preparation for the OCR call.
 *
 * VoucherVisionGO resizes every upload to at most 5,200,000 pixels
 * (app.py process_uploaded_file_with_resize / resize_image_to_max_pixels) and
 * OCR_Gemini._prepare_image_for_api re-encodes it as RGB JPEG quality 95 and
 * sends it inline. We do the same with Electron's nativeImage so no native
 * imaging dependency is needed. (VVGO actually OCRs a YOLO label collage cut
 * from the resized image; the emulator OCRs the whole resized image.)
 * nativeImage ignores a JPEG's EXIF orientation and the re-encode drops it, so
 * phone photos are turned upright first.
 */

const { uprightImage } = require("../image-normalize");

const MAX_PIXELS   = 5200000;
const JPEG_QUALITY = 95;

// Returns { data: Buffer, mimeType, width, height, resized }.
function prepareImage(bytes, mimeType) {
  const fallback = { data: bytes, mimeType: mimeType || "image/jpeg", width: 0, height: 0, resized: false };
  let resized = false;
  // The size is worked out on the upright image; uprightImage scales before it turns.
  const decoded = uprightImage(bytes, (width, height) => {
    if (width * height <= MAX_PIXELS) return null;
    // resize_image_to_max_pixels: scale by sqrt(max/current), then shrink until under the cap
    const scale = Math.sqrt(MAX_PIXELS / (width * height));
    let w = Math.floor(width * scale), h = Math.floor(height * scale);
    while (w * h > MAX_PIXELS) { w -= 1; h = Math.floor(height * (w / width)); }
    resized = true;
    return { width: w, height: h };
  });
  // null without Electron's nativeImage, or for TIFF/WebP — nativeImage decodes PNG/JPEG only
  if (!decoded) return fallback;

  const img = decoded.image;
  const { width, height } = img.getSize();
  return { data: img.toJPEG(JPEG_QUALITY), mimeType: "image/jpeg", width, height, resized };
}

module.exports = { prepareImage, MAX_PIXELS, JPEG_QUALITY };
