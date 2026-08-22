// Talk to the extraction API: one file in, one normalized result out.
//
// Network policy: a file is sent to exactly one place — the API endpoint —
// and nowhere else. No telemetry, no update checks, no third-party calls.
// The API processes documents in memory and stores nothing (the response's
// `retention` block says so per request); this CLI holds the same line.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_ENDPOINT = 'https://api.zerodoc.io/v1/extract';

const MIME = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.webp': 'image/webp',
};

export const SUPPORTED_EXTENSIONS = Object.keys(MIME);

export function mimeFor(path) {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
  return MIME[ext] ?? null;
}

// The fields the CSV/JSON surface, in output order. Mirrors the API's invoice
// model; anything else the API returns is preserved in `raw` for --format json.
export const FIELD_ORDER = [
  'supplier',
  'invoice_number',
  'invoice_date',
  'due_date',
  'currency',
  'net_amount',
  'vat_amount',
  'vat_rate',
  'total_amount',
  'vat_number',
  'iban',
  'customer_name',
];

// API field values are either { value, confidence } or bare scalars.
function fieldValue(fields, key) {
  const v = fields?.[key];
  if (v == null) return null;
  if (typeof v === 'object' && 'value' in v) return v.value ?? null;
  if (typeof v === 'string' || typeof v === 'number') return v;
  return null;
}

// One retry-aware request. 429 honours Retry-After; 5xx and network errors
// back off and retry; 4xx are permanent and fail fast (a bad key on file one
// should not burn a retry budget on file four hundred).
async function post(endpoint, apiKey, path, bytes, mime, { retries = 3, fetchImpl = fetch } = {}) {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    let res;
    try {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mime }), basename(path));
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'X-API-Key': apiKey },
        body: form,
      });
    } catch (err) {
      if (attempt > retries) throw new Error(`network error after ${retries} retries: ${err.message}`);
      await sleep(1000 * attempt);
      continue;
    }

    if (res.status === 429) {
      if (attempt > retries) throw new Error('rate limited (HTTP 429) — lower --concurrency or try later');
      const wait = Number(res.headers.get('Retry-After')) || 5;
      await sleep(wait * 1000);
      continue;
    }
    if (res.status >= 500) {
      if (attempt > retries) throw new Error(`server error (HTTP ${res.status}) after ${retries} retries`);
      await sleep(1500 * attempt);
      continue;
    }
    return res;
  }
}

/**
 * Extract one document. Returns a normalized row that is safe to serialize:
 * { file, status, fields: {...FIELD_ORDER}, mean_confidence, pages, error, raw }
 * Throws only for permanent, run-stopping problems (invalid API key).
 */
export async function extractFile(path, { apiKey, endpoint = DEFAULT_ENDPOINT, fetchImpl = fetch } = {}) {
  const mime = mimeFor(path);
  if (!mime) {
    return { file: path, status: 'skipped', error: 'unsupported file type', fields: {}, raw: null };
  }

  const bytes = await readFile(path);
  const res = await post(endpoint, apiKey, path, bytes, mime, { fetchImpl });

  const body = await res.text();
  let json = null;
  try {
    json = JSON.parse(body);
  } catch {
    /* non-JSON error body — handled below */
  }

  if (res.status === 401 || res.status === 403) {
    // Permanent for the whole run, not just this file.
    throw new Error(json?.error || `authentication failed (HTTP ${res.status}) — check your API key`);
  }
  if (!res.ok || !json) {
    return {
      file: path,
      status: 'error',
      error: json?.error || `request failed (HTTP ${res.status})`,
      fields: {},
      raw: json,
    };
  }

  const fields = {};
  for (const key of FIELD_ORDER) fields[key] = fieldValue(json.fields, key);

  return {
    file: path,
    status: json.status ?? 'ok',
    fields,
    mean_confidence: typeof json.mean_confidence === 'number' ? json.mean_confidence : null,
    pages: json.document?.page_count ?? null,
    error: null,
    raw: json,
  };
}
