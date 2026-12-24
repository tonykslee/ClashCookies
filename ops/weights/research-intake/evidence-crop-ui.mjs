import { createRedactedEvidenceCopy } from './evidence-crop.mjs';

const fileInput = document.querySelector('#image-file');
const stage = document.querySelector('#stage');
const image = document.querySelector('#source-image');
const overlay = document.querySelector('#overlay');
const context = overlay.getContext('2d');
const status = document.querySelector('#status');
const cropButton = document.querySelector('#crop-mode');
const maskButton = document.querySelector('#mask-mode');
const prepareButton = document.querySelector('#prepare');
const preview = document.querySelector('#prepared-image');
const download = document.querySelector('#download');

let mode = 'crop';
let objectUrl = '';
let preparedUrl = '';
let crop = null;
let redactions = [];
let dragStart = null;
let currentRect = null;

/** Announce a local preparation state without introducing a network request. */
function statusMessage(text) {
  status.textContent = text;
}

/** Convert the displayed pointer position to original screenshot pixels. */
function naturalPoint(event) {
  const bounds = overlay.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(image.naturalWidth, Math.round((event.clientX - bounds.left) * image.naturalWidth / bounds.width))),
    y: Math.max(0, Math.min(image.naturalHeight, Math.round((event.clientY - bounds.top) * image.naturalHeight / bounds.height))),
  };
}

/** Normalize a dragged rectangle so it can be used in either direction. */
function rectBetween(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

/** Render crop and black-mask guides over the local source image. */
function draw() {
  if (!image.naturalWidth) return;
  context.clearRect(0, 0, overlay.width, overlay.height);
  context.fillStyle = 'rgba(215, 168, 59, .15)';
  context.strokeStyle = '#f4d181';
  context.lineWidth = Math.max(2, Math.round(image.naturalWidth / 500));
  context.setLineDash([8, 5]);
  if (crop) context.strokeRect(crop.x, crop.y, crop.width, crop.height);
  context.fillStyle = '#000';
  for (const mask of redactions) context.fillRect(mask.x, mask.y, mask.width, mask.height);
  if (currentRect) {
    if (mode === 'redact') { context.fillStyle = 'rgba(0,0,0,.7)'; context.fillRect(currentRect.x, currentRect.y, currentRect.width, currentRect.height); }
    else { context.strokeStyle = '#f4d181'; context.strokeRect(currentRect.x, currentRect.y, currentRect.width, currentRect.height); }
  }
}

/** Switch between crop selection and private-detail masking. */
function setMode(next) {
  mode = next;
  cropButton.classList.toggle('selected', mode === 'crop');
  maskButton.classList.toggle('selected', mode === 'redact');
  statusMessage(mode === 'crop' ? 'Drag to choose the crop area.' : 'Drag over private details to black them out.');
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    statusMessage('Choose a PNG, JPEG, or WebP screenshot no larger than 5 MB.');
    fileInput.value = '';
    return;
  }
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(file);
  image.onload = () => {
    overlay.width = image.naturalWidth;
    overlay.height = image.naturalHeight;
    crop = { x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight };
    redactions = [];
    currentRect = null;
    stage.hidden = false;
    prepareButton.disabled = false;
    preview.hidden = true;
    download.hidden = true;
    draw();
    statusMessage('The whole screenshot is selected. Crop or black out private details before preparing the copy.');
  };
  image.src = objectUrl;
});

overlay.addEventListener('pointerdown', (event) => {
  if (!image.naturalWidth) return;
  overlay.setPointerCapture(event.pointerId);
  dragStart = naturalPoint(event);
  currentRect = { ...dragStart, width: 0, height: 0 };
});
overlay.addEventListener('pointermove', (event) => {
  if (!dragStart) return;
  currentRect = rectBetween(dragStart, naturalPoint(event));
  draw();
});
overlay.addEventListener('pointerup', (event) => {
  if (!dragStart) return;
  const selected = rectBetween(dragStart, naturalPoint(event));
  dragStart = null;
  currentRect = null;
  if (selected.width < 2 || selected.height < 2) { draw(); return; }
  if (mode === 'crop') crop = selected;
  else if (redactions.length < 100) redactions.push(selected);
  else { statusMessage('Remove a mask before adding another.'); }
  draw();
});

cropButton.addEventListener('click', () => setMode('crop'));
maskButton.addEventListener('click', () => setMode('redact'));
document.querySelector('#clear-masks').addEventListener('click', () => { redactions = []; draw(); statusMessage('Redaction masks cleared.'); });
prepareButton.addEventListener('click', async () => {
  try {
    const file = fileInput.files?.[0];
    if (!file || !crop) throw new Error('Choose a screenshot and select a crop first.');
    const blob = await createRedactedEvidenceCopy(file, { crop, redactions });
    if (preparedUrl) URL.revokeObjectURL(preparedUrl);
    preparedUrl = URL.createObjectURL(blob);
    preview.src = preparedUrl;
    preview.hidden = false;
    download.href = preparedUrl;
    download.hidden = false;
    statusMessage(`Prepared a local ${Math.ceil(blob.size / 1024)} KB PNG. Inspect the preview, then download the redacted copy.`);
  } catch (error) {
    statusMessage(error.message);
  }
});

window.addEventListener('beforeunload', () => {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  if (preparedUrl) URL.revokeObjectURL(preparedUrl);
});
