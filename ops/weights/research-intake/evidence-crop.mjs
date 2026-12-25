const MAX_INPUT_BYTES = 5 * 1024 * 1024;
const MAX_EDGE = 8192;
const MAX_PIXELS = 40_000_000;

/** Validate a crop or redaction rectangle in source-image pixel coordinates. */
function rect(value, label) {
  if (!value || ![value.x, value.y, value.width, value.height].every(Number.isSafeInteger)) {
    throw new Error(`${label} must use whole pixel coordinates.`);
  }
  if (value.x < 0 || value.y < 0 || value.width < 1 || value.height < 1) {
    throw new Error(`${label} must be a positive rectangle inside the image.`);
  }
  return value;
}

/** Create one cropped PNG copy with explicit opaque masks and no inherited metadata. */
export async function createRedactedEvidenceCopy(file, { crop, redactions = [] } = {}) {
  if (!(file instanceof Blob) || file.size < 1 || file.size > MAX_INPUT_BYTES) {
    throw new Error('Choose a screenshot no larger than 5 MB.');
  }
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a PNG, JPEG, or WebP screenshot.');
  }
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width > MAX_EDGE || bitmap.height > MAX_EDGE || bitmap.width * bitmap.height > MAX_PIXELS) {
      throw new Error('Screenshot dimensions exceed the safe review limit.');
    }
    const selected = rect(crop, 'Crop');
    if (selected.x + selected.width > bitmap.width || selected.y + selected.height > bitmap.height) {
      throw new Error('Crop rectangle must stay inside the screenshot.');
    }
    if (!Array.isArray(redactions) || redactions.length > 100) throw new Error('Use at most 100 redaction masks.');
    const canvas = document.createElement('canvas');
    canvas.width = selected.width;
    canvas.height = selected.height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('This browser cannot prepare the redacted screenshot.');
    context.drawImage(bitmap, selected.x, selected.y, selected.width, selected.height, 0, 0, selected.width, selected.height);
    context.fillStyle = '#000';
    for (const raw of redactions) {
      const mask = rect(raw, 'Redaction mask');
      if (mask.x + mask.width > bitmap.width || mask.y + mask.height > bitmap.height) {
        throw new Error('Redaction masks must stay inside the screenshot.');
      }
      const left = Math.max(mask.x, selected.x);
      const top = Math.max(mask.y, selected.y);
      const right = Math.min(mask.x + mask.width, selected.x + selected.width);
      const bottom = Math.min(mask.y + mask.height, selected.y + selected.height);
      if (right > left && bottom > top) context.fillRect(left - selected.x, top - selected.y, right - left, bottom - top);
    }
    const output = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!output || output.size > MAX_INPUT_BYTES) throw new Error('Prepared screenshot exceeds 5 MB.');
    return output;
  } finally {
    bitmap.close();
  }
}
