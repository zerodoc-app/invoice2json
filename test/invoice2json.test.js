import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractFile } from '../src/extract.js';
import { toCsv, toNdjson, CSV_COLUMNS } from '../src/output.js';
import { parseArgs, discoverFiles, runPool } from '../src/cli.js';

const SAMPLE_RESPONSE = {
  request_id: 'req_test',
  status: 'ok',
  processing_time_ms: 412,
  document: { mime_type: 'application/pdf', page_count: 1, size_bytes: 100 },
  fields: {
    supplier: { value: 'Finance, "Trading" Ltd', confidence: 0.98 },
    invoice_number: { value: 'INV-1', confidence: 0.99 },
    total_amount: { value: 1200, confidence: 0.97 },
    currency: { value: 'GBP', confidence: 0.99 },
  },
  mean_confidence: 0.97,
  retention: { stored: false },
};

// A tiny stand-in for the API: happy path, one 429-then-ok, and auth failure.
function mockApi() {
  let hits429 = 0;
  const server = createServer((req, res) => {
    const key = req.headers['x-api-key'];
    if (key === 'bad') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid API key' }));
      return;
    }
    if (key === 'flaky' && hits429 === 0) {
      hits429 += 1;
      res.writeHead(429, { 'Retry-After': '0', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'slow down' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(SAMPLE_RESPONSE));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}/v1/extract`, close: () => server.close() });
    });
  });
}

async function tempInvoice(name = 'a.pdf') {
  const dir = await mkdtemp(join(tmpdir(), 'i2j-'));
  const path = join(dir, name);
  await writeFile(path, '%PDF-1.4 test');
  return { dir, path };
}

test('extractFile normalizes the API response', async () => {
  const api = await mockApi();
  const { dir, path } = await tempInvoice();
  try {
    const row = await extractFile(path, { apiKey: 'ok', endpoint: api.url });
    assert.equal(row.status, 'ok');
    assert.equal(row.fields.supplier, 'Finance, "Trading" Ltd');
    assert.equal(row.fields.total_amount, 1200);
    assert.equal(row.fields.iban, null); // absent field -> null, not undefined
    assert.equal(row.mean_confidence, 0.97);
    assert.equal(row.pages, 1);
  } finally {
    api.close();
    await rm(dir, { recursive: true });
  }
});

test('extractFile retries a 429 and succeeds', async () => {
  const api = await mockApi();
  const { dir, path } = await tempInvoice();
  try {
    const row = await extractFile(path, { apiKey: 'flaky', endpoint: api.url });
    assert.equal(row.status, 'ok');
  } finally {
    api.close();
    await rm(dir, { recursive: true });
  }
});

test('extractFile throws on auth failure (run-stopping)', async () => {
  const api = await mockApi();
  const { dir, path } = await tempInvoice();
  try {
    await assert.rejects(() => extractFile(path, { apiKey: 'bad', endpoint: api.url }), /API key/);
  } finally {
    api.close();
    await rm(dir, { recursive: true });
  }
});

test('unsupported extensions become skipped rows, not requests', async () => {
  const { dir } = await tempInvoice();
  const path = join(dir, 'notes.txt');
  await writeFile(path, 'not a document');
  try {
    const row = await extractFile(path, { apiKey: 'ok', endpoint: 'http://127.0.0.1:1' });
    assert.equal(row.status, 'skipped');
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('toCsv quotes embedded commas and doubles quotes (RFC 4180)', () => {
  const csv = toCsv([
    { file: 'a.pdf', status: 'ok', fields: { supplier: 'Finance, "Trading" Ltd' }, mean_confidence: 0.9 },
  ]);
  const [header, row] = csv.trim().split('\n');
  assert.equal(header, CSV_COLUMNS.join(','));
  assert.ok(row.includes('"Finance, ""Trading"" Ltd"'));
});

test('toNdjson drops raw and emits one line per row', () => {
  const out = toNdjson([
    { file: 'a.pdf', status: 'ok', fields: {}, raw: { big: 'blob' } },
    { file: 'b.pdf', status: 'error', fields: {}, raw: null },
  ]);
  const lines = out.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(!lines[0].includes('blob'));
});

test('parseArgs: format guessed from --out, bounds checked', () => {
  assert.equal(parseArgs(['x.pdf', '--out', 'a.json']).format, 'json');
  assert.equal(parseArgs(['x.pdf', '-o', 'a.ndjson']).format, 'ndjson');
  assert.equal(parseArgs(['x.pdf']).format, 'csv');
  assert.throws(() => parseArgs(['x.pdf', '-c', '99']), /concurrency/);
  assert.throws(() => parseArgs(['x.pdf', '--format', 'xml']), /unknown format/);
  assert.throws(() => parseArgs(['--wat']), /unknown option/);
});

test('discoverFiles walks directories and dedupes', async () => {
  const { dir, path } = await tempInvoice('one.pdf');
  await writeFile(join(dir, 'two.JPG'), 'x');
  await writeFile(join(dir, 'skip.txt'), 'x');
  try {
    const files = await discoverFiles([dir, path]);
    assert.equal(files.length, 2); // one.pdf deduped, txt skipped, JPG case-insensitive
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('runPool preserves result order under concurrency', async () => {
  const items = [30, 5, 20, 1];
  const results = await runPool(
    items,
    async (ms) => {
      await new Promise((r) => setTimeout(r, ms));
      return ms;
    },
    3,
  );
  assert.deepEqual(results, items);
});
