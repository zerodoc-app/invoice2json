# invoice2json

[![npm](https://img.shields.io/npm/v/invoice2json)](https://www.npmjs.com/package/invoice2json)
[![CI](https://github.com/zerodoc-app/invoice2json/actions/workflows/ci.yml/badge.svg)](https://github.com/zerodoc-app/invoice2json/actions/workflows/ci.yml)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](https://www.npmjs.com/package/invoice2json?activeTab=dependencies)

Turn a folder of invoice PDFs, photos and scans into a clean CSV or JSON ledger — one command.

```bash
export ZERODOC_API_KEY=zk_...        # free key: https://zerodoc.io/signup?utm_source=invoice2json&utm_medium=readme
npx invoice2json ./invoices --out ledger.csv
```

```
extracting 214 documents…
  ✓ [1/214] invoices/2026-01-acme.pdf
  ✓ [2/214] invoices/2026-01-scan-004.jpg
  ~ [3/214] invoices/coffee-stained.jpg — unreadable
  ...
wrote ledger.csv
```

Every row: supplier, invoice number, dates, net / VAT / total, currency, VAT number, IBAN, customer — plus a confidence score per document. Typed values, not raw OCR text.

## Why

Everyone has the shoebox: a year of invoices as PDFs in email attachments, phone photos, and scanner output, needed as *rows* — for bookkeeping, VAT returns, expense claims, or migrating an accounting system. Retyping them is misery; generic OCR gives you text, not fields.

`invoice2json` sends each document to the [Zerodoc](https://zerodoc.io?utm_source=invoice2json&utm_medium=readme) extraction API — purpose-built for UK/EU invoices — and writes the structured result. 200 pages/month are free, no card required.

## Install & use

Requires Node 18+. No install needed with `npx`, or:

```bash
npm install -g invoice2json
```

```
invoice2json [options] <file-or-directory> [more...]

  -o, --out <file>       write to a file (default: stdout)
  -f, --format <fmt>     csv | json | ndjson (default: csv, or guessed from --out)
  -k, --api-key <key>    API key (default: $ZERODOC_API_KEY)
  -c, --concurrency <n>  parallel uploads, 1–8 (default: 2)
      --endpoint <url>   override the API endpoint
  -q, --quiet            no progress on stderr
```

Recipes:

```bash
# A whole year, one ledger
invoice2json ./invoices-2026 --out 2026.csv

# Full structured JSON (includes the complete API response per document)
invoice2json inv.pdf --format json

# Stream + filter with standard tools
invoice2json ./inbox -f ndjson | jq 'select(.fields.total_amount > 1000)'
```

Documents that can't be read (a blurry photo, a rotated scan) come back as `unreadable` rows instead of wrong guesses — the API [refuses to guess](https://zerodoc.io/security?utm_source=invoice2json&utm_medium=readme) rather than inventing numbers. Exit code is `0` when everything extracted, `1` if any file errored, `2` for usage mistakes.

## Where your documents go (and don't)

Worth being precise, since invoices are sensitive:

- Each file is sent to **exactly one place**: the extraction API endpoint. This tool has **no telemetry, no update checks, no third-party calls** — and **zero dependencies**, so you can audit every line in one sitting.
- The API processes documents **in memory on EU servers and stores nothing** — there is no storage code path, and every response carries `"retention": { "stored": false }`. No training on your content, no third-party AI. Details: [zerodoc.io/security](https://zerodoc.io/security?utm_source=invoice2json&utm_medium=readme).

## Development

```bash
npm test        # node:test, mock API server, no network
```

Issues and PRs welcome. MIT © [Zerodoc](https://zerodoc.io).
