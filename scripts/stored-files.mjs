// What may be put in the file store, by whom, and how it is handed back. The
// store itself takes any key and any bytes; what this app keeps in it is
// pictures — icons, and the ones uploaded for slides — and its own branding.

import { posix } from 'node:path';
import { ICON_EXTENSIONS, MAX_ICON_BYTES, MAX_PICTURE_BYTES, looksExecutable } from '../app/js/rules.js';
import { ADMINISTRATOR, CONTRIBUTOR } from './roles.mjs';

const failure = (status, message) => Object.assign(new Error(message), { status });

const TYPES = {
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
};
const extension = (key) => posix.extname(key).toLowerCase();

/** What a stored file is served as. Anything that is not a picture or data is a download, whatever it is called. */
export const storedType = (key) => TYPES[extension(key)] ?? 'application/octet-stream';

/** Where a file may be put, by whom, and how large it may be. */
const PLACES = [
  { under: /^data\/icons\/[^/]+$/, extensions: ICON_EXTENSIONS, most: MAX_ICON_BYTES, role: CONTRIBUTOR },
  { under: /^data\/pictures\/[^/]+$/, extensions: ICON_EXTENSIONS, most: MAX_PICTURE_BYTES, role: CONTRIBUTOR },
  // The branding is on the sign-in page, which people type nothing into and trust all the same.
  { under: /^data\/brand\/[^/]+$/, extensions: ICON_EXTENSIONS, most: MAX_PICTURE_BYTES, role: ADMINISTRATOR },
  { under: /^data\/settings\.json$/, extensions: ['.json'], most: 64 * 1024, role: ADMINISTRATOR },
];

const STARTS = {
  '.png': [[0x89, 0x50, 0x4e, 0x47]], '.jpg': [[0xff, 0xd8, 0xff]], '.jpeg': [[0xff, 0xd8, 0xff]], '.webp': [[0x52, 0x49, 0x46, 0x46]],
};

/** Where a key may be written, and the role it takes; or a failure that says there is no such place. */
export function placeFor(key) {
  const place = PLACES.find((one) => one.under.test(key));
  if (!place || !place.extensions.includes(extension(key)) || /[\u0000-\u001f\\:]/.test(key)) {
    throw failure(403, 'Only pictures are stored: icons under data/icons/ and slides’ pictures under data/pictures/.');
  }
  return place;
}

/** Whether what was sent is what its name says. The page checks this too; the page is not who might be sending it. */
export function checkStored(key, place, body) {
  if (body.length > place.most) throw failure(413, `That file must be under ${Math.round(place.most / 1024)} KB.`);
  const kind = extension(key);
  if (kind === '.svg') {
    const markup = body.toString('utf8');
    if (!/<svg[\s>]/i.test(markup) || /<!ENTITY/i.test(markup) || looksExecutable(markup)) {
      throw failure(400, 'That SVG is not a plain drawing, so it was not saved.');
    }
  } else if (kind === '.json') {
    try {
      const settings = JSON.parse(body.toString('utf8'));
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error();
    } catch {
      throw failure(400, 'The settings are not valid JSON.');
    }
  } else if (!STARTS[kind].some((bytes) => bytes.every((byte, i) => body[i] === byte))) {
    throw failure(400, `That is not a ${kind.slice(1)} picture, whatever it is called.`);
  }
}
