<p align="center">
  <img src="assets/logo/website-logo-128.png" alt="BreezeFill" width="88" height="88">
</p>

<h1 align="center">BreezeFill</h1>

<p align="center">
  Turns a doctor's consultation note into a filled Singapore insurance claim form.
</p>

---

The doctor pastes their note. BreezeFill proposes an answer for every box on the
claim form and shows the sentence each answer came from. The doctor accepts or
corrects each one, then submits the form themselves.

BreezeFill never submits a form, never overwrites an answer already in a box,
and keeps nothing about a patient after the request ends. A blank box is
preferred to a guessed one.

## Two ways a claim arrives

| | Insurer web portal | Insurer PDF |
|---|---|---|
| Where the doctor works | Chrome extension side panel | `breezefill.com/#/app` |
| Where redaction runs | In the browser tab | On the server |
| Result | Values written into the insurer's page | A filled PDF to print and sign |
| Route | `POST /map-redacted` | `POST /map`, then `POST /forms/{id}/pdf` |

## Review rules

- An answer not stated directly in the note (`inferred`) needs an explicit accept click.
- An ambiguous date such as `03/07` always waits for the doctor to confirm.
- If a field has a fixed list of options, an answer that isn't on the list is left `missing` instead of being matched to the closest option.

## Privacy

The model that answers the form never sees patient identifiers.

1. **Demographics are read by pattern, never by a model.** Name, NRIC, DOB,
   phone, address and policy number are pulled from the paste with regexes,
   copied onto the form directly, and used as the redaction dictionary.
2. **Three redaction passes.** Pass 1 removes the demographics themselves.
   Pass 2 removes shaped identifiers nobody entered (NRIC, phone, email).
   Pass 3 is an Anthropic call that checks the already-redacted text for
   anything missed. The shapes live in `extension/privacy/patterns.json`, which
   both the Python and JavaScript code read.
3. **Pass 3 is the known gap.** A name has no shape, so a name that pass 1 misses
   reaches Anthropic in the pass 3 call. `tests/fixtures/redaction_corpus.json`
   tags these cases `sweep_only`.
4. **On the extension path, identifiers stay in the browser.** The panel redacts
   in the tab and keeps the token map. `/map-redacted` takes no patient record.
   The website's PDF path sends the raw note to `/map` and redacts on the server.
5. **Only blank forms are stored.** The form bank (`backend/form_bank.py`) keeps
   blank insurer PDFs and the schemas derived from them. A PDF with answers
   already in it is refused.
6. **Inference is not in Singapore.** The function runs in Vercel `sin1`, but
   the Anthropic API has no Singapore region. The privacy policy discloses this.

## Running it

Needs Python 3.11+, Node.js 20+ and an `ANTHROPIC_API_KEY`.

```bash
# Backend
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
export ANTHROPIC_API_KEY="sk-ant-..."
.venv/bin/python -m uvicorn main:app --app-dir backend --port 8000

# Website (expects the backend on :8000)
cd frontend && npm install && npm run dev

# Extension: chrome://extensions -> Developer mode -> Load unpacked -> extension/
```

Tests run offline, with every model call stubbed:

```bash
.venv/bin/python -m pytest -q     # backend
npm test                          # extension
cd frontend && npm test           # website
```

### Configuration

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Required for mapping, pass 3 and reading uploaded forms |
| `FORMFILL_MAPPING_MODEL`, `FORMFILL_SWEEP_MODEL`, `FORMFILL_DERIVE_MODEL`, `FORMFILL_VISION_MODEL` | Model per task. All default to `claude-opus-5` |
| `FORMFILL_DISABLE_SWEEP` | `1` skips pass 3 |
| `FORMFILL_INFERENCE_GEO` | Passed to the API (`us` or `global`) |
| `FORMFILL_SHOW_INTERNAL` | `1` lists internal test schemas in `GET /forms` |
| `FORMFILL_ALLOWED_ORIGINS` | CORS allowlist for the website |
| `FORMFILL_REQUIRE_LICENCE`, `FORMFILL_LICENCE_SECRET` | Subscription gate. Fails closed |
| `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` | Checkout |
| `BLOB_READ_WRITE_TOKEN` | Form bank storage. Without it, nothing is cached |
| `VITE_API_URL`, `VITE_STRIPE_PAYMENT_LINK` | Website build settings |

## Layout

```
extension/   Chrome MV3 side panel: parsing, redaction and filling, in the tab
backend/     FastAPI. Routes, redaction, mapping, form intake, PDF filling
  schemas/   One hand-authored schema per known form
frontend/    Website: landing page, demo, and the PDF claim app at #/app
forms/       Source insurer PDFs
scripts/     Overlay calibration and asset generation
tests/       Backend tests
docs/        Commands, decisions, release notes
```

## API

`‡` = behind the subscription gate when `FORMFILL_REQUIRE_LICENCE` is on.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/forms` | List the known form schemas |
| `POST` | `/forms/known` | Check by SHA-256 whether a form has been read before |
| `POST` | `/forms/upload` ‡ | Blank PDF in, schema out |
| `POST` | `/forms/{id}/proof` | The form with each box stamped with its field id |
| `POST` | `/notes/extract` | Note PDF to text |
| `POST` | `/parse` | Pasted block to demographic fields |
| `POST` | `/map` ‡ | Redact and map a raw note (website) |
| `POST` | `/map-redacted` ‡ | Map an already-redacted note (extension) |
| `POST` | `/map-live` ‡ | Map against live page labels. Not called by shipping code |
| `POST` | `/forms/{id}/pdf` | Return the filled PDF |
| `POST` | `/checkout` | Open Stripe Checkout |
| `POST` | `/licence/claim` | Exchange a paid Stripe session for a licence token |
| `GET` | `/health` | Liveness and which form bank is in use |
| `GET` | `/download/breezefill-extension.zip` | The current extension build |

## Adding an insurer form

Usually not needed: a doctor uploads the blank form at `#/app` and the server
reads it into a schema. To hand-author one:

1. Put the fillable PDF in `forms/`.
2. List its fields: `.venv/bin/python backend/pdf_fill.py forms/your_form.pdf`
3. Write `backend/schemas/your_form.json`, mapping each field to a demographic
   (`"source": "demographics.full_name"`) or to the model (`"source": "llm"`
   with a `description`).
4. Restart the backend.

For a flat scan, use `scripts/calibrate_overlay.py` (and `--proof`) to place
boxes. For a web form, author the schema from a learn-mode dump
(`extension/learn/dump.js`) using the page's own wording.

## Limitations

- Boxes on a scanned form are placed by the model. Check them with `POST /forms/{id}/proof`.
- Closing the tab mid-review loses the claim; the server keeps no copy.
- Some fields are skipped on purpose, including signatures and signing dates.
- The reviewing doctor is responsible for every submitted form.
