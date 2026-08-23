#!/usr/bin/env node
// invoice2json — a folder of invoices in, a ledger out.
//
// Design rules:
//  - zero runtime dependencies (Node >= 18: fetch/FormData/Blob built in)
//  - a file is sent to the extraction API and NOWHERE else; no telemetry
//  - one bad document never kills the run — it becomes an error row
//  - exit 0: all extracted · 1: some files failed · 2: usage error

import { readdir, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { extname, join } from 'node:path';
import process from 'node:process';
import { extractFile, DEFAULT_ENDPOINT, SUPPORTED_EXTENSIONS } from './extract.js';
import { toCsv, toJson, toNdjson } from './output.js';

const HELP = `invoice2json — turn invoice PDFs, photos and scans into CSV or JSON

Usage:
  invoice2json [options] <file-or-directory> [more...]

Options:
  -o, --out <file>          write output to a file (default: stdout)
  -f, --format <fmt>        csv | json | ndjson (default: csv, or guessed
                            from --out extension)
  -k, --api-key <key>       API key (default: $ZERODOC_API_KEY)
  -c, --concurrency <n>     parallel uploads (default: 2)
      --endpoint <url>      override the API endpoint (self-hosters/testing)
  -q, --quiet               no progress output on stderr
  -h, --help                show this help
  -v, --version             show version

Examples:
  export ZERODOC_API_KEY=zk_...
  invoice2json ./invoices --out ledger.csv
  invoice2json scan1.pdf scan2.jpg --format json
  invoice2json ./2025/ ./2026/ -f ndjson | grep -i "acme"

Get a free API key (200 pages/month, no card):
  https://zerodoc.io/signup?utm_source=invoice2json&utm_medium=cli
`;

function fail(msg) {
  process.stderr.write(`invoice2json: ${msg}\n`);
  process.exit(2);
}

export function parseArgs(argv) {
  const opts = {
    inputs: [],
    out: null,
    format: null,
    apiKey: process.env.ZERODOC_API_KEY ?? null,
    concurrency: 2,
    endpoint: DEFAULT_ENDPOINT,
    quiet: false,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${a} needs a value`);
      return argv[i];
    };
    switch (a) {
      case '-o': case '--out': opts.out = next(); break;
      case '-f': case '--format': opts.format = next(); break;
      case '-k': case '--api-key': opts.apiKey = next(); break;
      case '-c': case '--concurrency': opts.concurrency = Number(next()); break;
      case '--endpoint': opts.endpoint = next(); break;
      case '-q': case '--quiet': opts.quiet = true; break;
      case '-h': case '--help': opts.help = true; break;
      case '-v': case '--version': opts.version = true; break;
      default:
        if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
        opts.inputs.push(a);
    }
  }
  if (!opts.format) {
    // Guess from the output filename; default to csv (the shoebox use case).
    if (opts.out?.endsWith('.json')) opts.format = 'json';
    else if (opts.out?.endsWith('.ndjson') || opts.out?.endsWith('.jsonl')) opts.format = 'ndjson';
    else opts.format = 'csv';
  }
  if (!['csv', 'json', 'ndjson'].includes(opts.format)) throw new Error(`unknown format "${opts.format}"`);
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 8) {
    throw new Error('--concurrency must be an integer between 1 and 8');
  }
  return opts;
}

// Expand directories (one level of recursion into subdirectories) into the
// supported document files, sorted for stable output order.
export async function discoverFiles(inputs) {
  const found = [];
  async function addDir(dir, depth) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2) await addDir(path, depth + 1);
      } else if (SUPPORTED_EXTENSIONS.includes(extname(entry.name).toLowerCase())) {
        found.push(path);
      }
    }
  }
  for (const input of inputs) {
    const s = await stat(input).catch(() => null);
    if (!s) throw new Error(`no such file or directory: ${input}`);
    if (s.isDirectory()) await addDir(input, 0);
    else found.push(input);
  }
  return [...new Set(found)].sort();
}

// Live progress on stderr. In an interactive terminal the file(s) currently
// uploading get a status line with moving dots — "extracting a.pdf [3/12] .." —
// redrawn in place; each finished file replaces it with a permanent ✓/~/✗ line.
// When stderr is not a TTY (CI, `2>log`) there is nothing to animate and ANSI
// rewrites would just litter the log, so only the permanent lines are written.
// --quiet suppresses everything. `stream` is injectable for tests.
export function startProgress(total, { quiet = false, stream = process.stderr } = {}) {
  const write = quiet ? () => {} : (s) => stream.write(s);
  const animate = !quiet && stream.isTTY === true;
  const inFlight = new Set();
  let done = 0;
  let frame = 0;
  let timer = null;

  function redraw() {
    if (inFlight.size === 0) return write('\r\x1b[K');
    const [first] = inFlight;
    const more = inFlight.size > 1 ? ` (+${inFlight.size - 1} more)` : '';
    const dots = '.'.repeat(1 + (frame % 3));
    write(`\r\x1b[K  extracting ${first}${more} [${done}/${total}] ${dots}`);
  }

  return {
    start(file) {
      inFlight.add(file);
      if (!animate) return;
      redraw();
      timer ??= setInterval(() => { frame += 1; redraw(); }, 400);
    },
    finish(file, line) {
      inFlight.delete(file);
      done += 1;
      if (animate) write('\r\x1b[K');
      write(line);
      if (animate) redraw();
    },
    // Clear the status line and stop the timer (which would otherwise hold the
    // event loop open). Safe to call when nothing was ever animated.
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (animate) write('\r\x1b[K');
    },
  };
}

// Small worker pool: N files in flight, order of results preserved.
export async function runPool(files, worker, concurrency) {
  const results = new Array(files.length);
  let nextIndex = 0;
  async function lane() {
    for (;;) {
      const i = nextIndex++;
      if (i >= files.length) return;
      results[i] = await worker(files[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, lane));
  return results;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    fail(`${err.message} (try --help)`);
  }

  if (opts.help) { process.stdout.write(HELP); return; }
  if (opts.version) {
    // Plain read, not JSON import attributes — those need Node >= 20.10 and
    // the engines floor is 18.
    const { readFile } = await import('node:fs/promises');
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (opts.inputs.length === 0) fail('no input files (try --help)');
  if (!opts.apiKey) {
    fail('no API key. Set ZERODOC_API_KEY or pass --api-key.\nFree key (200 pages/month, no card): https://zerodoc.io/signup?utm_source=invoice2json&utm_medium=cli');
  }

  const files = await discoverFiles(opts.inputs).catch((err) => fail(err.message));
  if (files.length === 0) fail(`no supported documents found (${SUPPORTED_EXTENSIONS.join(' ')})`);

  const log = opts.quiet ? () => {} : (msg) => process.stderr.write(msg);
  log(`extracting ${files.length} document${files.length === 1 ? '' : 's'}…\n`);

  const progress = startProgress(files.length, { quiet: opts.quiet });
  let done = 0;
  let fatal = null;
  const rows = await runPool(
    files,
    async (file) => {
      if (fatal) return { file, status: 'skipped', error: 'run aborted', fields: {}, raw: null };
      progress.start(file);
      let row;
      try {
        row = await extractFile(file, { apiKey: opts.apiKey, endpoint: opts.endpoint });
      } catch (err) {
        // extractFile throws only for run-stopping problems (auth).
        fatal = err;
        progress.finish(file, '');
        return { file, status: 'error', error: err.message, fields: {}, raw: null };
      }
      done += 1;
      const mark = row.status === 'ok' ? '✓' : row.status === 'unreadable' ? '~' : '✗';
      progress.finish(file, `  ${mark} [${done}/${files.length}] ${file}${row.error ? ` — ${row.error}` : ''}\n`);
      return row;
    },
    opts.concurrency,
  );
  progress.stop();

  if (fatal) fail(fatal.message);

  const serialize = { csv: toCsv, json: toJson, ndjson: toNdjson }[opts.format];
  const output = serialize(rows);
  if (opts.out) {
    await writeFile(opts.out, output);
    log(`wrote ${opts.out}\n`);
  } else {
    process.stdout.write(output);
  }

  const failed = rows.filter((r) => r.status !== 'ok' && r.status !== 'unreadable').length;
  const unreadable = rows.filter((r) => r.status === 'unreadable').length;
  if (unreadable) log(`${unreadable} document${unreadable === 1 ? '' : 's'} reported unreadable (kept as rows).\n`);
  process.exit(failed > 0 ? 1 : 0);
}

// Only run when invoked as a CLI, so tests can import the internals.
// argv[1] must be realpath'd: bin shims are SYMLINKS (npm link / -g / npx),
// and comparing the symlink path against this module's resolved URL silently
// ran nothing at all — pathToFileURL also handles spaces the naive template
// literal didn't.
const invokedAsCli = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (invokedAsCli) {
  main().catch((err) => {
    process.stderr.write(`invoice2json: ${err.message}\n`);
    process.exit(1);
  });
}
