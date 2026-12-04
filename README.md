<p align="center">
  <img src="assets/logo/website-logo-128.png" alt="BreezeFill" width="88" height="88">
</p>

<h1 align="center">BreezeFill</h1>

<p align="center">
  <strong>Turn a consultation note into a filled insurance claim form —<br>
  without the patient's identifiers leaving the doctor's browser,<br>
  and without a single answer going in unreviewed.</strong>
</p>

---

A Singapore GP finishes a consultation, opens the insurer's claim form, and
starts retyping the clinical story they have just written down. BreezeFill reads
that note instead, proposes an answer for every box on the form, and shows each
one next to the sentence it came from. The doctor corrects what is wrong,
accepts what is right, and submits the form themselves.

Three things it will not do, by design:

- **It never submits.** It fills in place and stops. The doctor clicks submit and signs.
- **It never overwrites an answer that is already there.** A filled box was filled by a human.
- **It never keeps anything about a patient.** No claim store, no session, no id — patient data exists only for the life of the request that carried it in.

**Precision over coverage is the product's core bet.** A blank box costs the
doctor a few seconds of handwriting. A wrong value gets signed and submitted to
an insurer as their own clinical statement. Nothing here is tuned for fill rate.

---

## The two ways a claim arrives

Doctors get both, and the work is a mix.

| | **The insurer's web portal** | **A PDF the insurer emailed** |
|---|---|---|
| Where you work | A Chrome side panel beside the form | `breezefill.com/#/app` in any browser |
| Where redaction runs | **In the tab**, before anything is sent | On the server, on arrival |
| What you get back | Values written into the insurer's own page | A filled PDF to print, sign and submit |
| Endpoint | `POST /map-redacted` | `POST /map` → `POST /forms/{id}/pdf` |

Insurers increasingly mail a tokenised link to a JS-rendered form rather than a
PDF, and a filled PDF is the wrong artefact for that channel — which is why the
extension exists. The PDF path stays because not every insurer has moved.

---

## What a claim actually looks like

The doctor pastes their note as it sits in the clinic system. One block, no
form to fill in first (excerpt):

```
Chua Beng Huat · S7211043C · 04/11/1972 · 91112233 ·
18 Toa Payoh Lorong 4, Singapore 310018 · Policy GHS-4471902

First seen 12/03/2026 with 2 days of periumbilical pain migrating to the right
iliac fossa... CT abdomen 12/03/2026 showed acute appendicitis with no perforation.
Admitted to Tan Tock Seng Hospital 12/03/2026, discharged 15/03/2026.
Laparoscopic appendicectomy 13/03/2026 by Dr Ong Wei Sheng. Operation code
SF849A, Medisave table 4B. MC 14 days from 13/03/2026 to 26/03/2026.
[...]
```

The review screen then shows one row per box on the form — 24 of them for the
AIA GHS claim. Every row carries a **status** and, where the note supports it,
**the sentence it came from**:

| Field | Value | Status | Where it came from |
|---|---|---|---|
| Patient name | Chua Beng Huat | *demographic* | Read by pattern, never sent to a model |
| NRIC / FIN | S7211043C | *demographic* | Read by pattern, never sent to a model |
| Final diagnosis | Acute appendicitis | **extracted** | *"CT abdomen 12/03/2026 showed acute appendicitis"* |
| Hospital admission dates | 12/03/26 – 15/03/26 | **extracted** | *"Admitted to Tan Tock Seng Hospital 12/03/2026, discharged 15/03/2026"* |
| Operation code | SF849A | **extracted** | *"Operation code SF849A, Medisave table 4B"* |
| ICD-10 code | K35.80 | **inferred** | not stated in the note — needs an explicit accept click |
| Size of excision | — | **missing** | the note does not say; the doctor writes it by hand |

*(Illustrative, using the sample note that ships in the panel. Statuses are the
model's; `missing` is what an unanswerable question is supposed to return.)*

Three rules govern that screen and none of them are negotiable:

- **Anything not directly `extracted` needs an explicit accept click.** Editing a value counts as accepting it.
- **An ambiguous date is held for confirmation whatever its status.** A note can say `03/07` perfectly clearly and still not say whether that is 3 July or 7 March. Nothing downstream can settle that, so the doctor does — and the row spells both readings out.
- **An off-list answer is `missing`, never the nearest option.** Where a field declares its permitted answers, case and whitespace are forgiven and nothing else. A near-miss snapped across by string distance is indistinguishable in review from an answer the notes supported.

---

## The privacy model

The pipeline is arranged so that **the model answering the form never sees a
patient identifier**. That is the claim, and it is narrower than "identifiers
never reach the API" — see the sweep below.

**1. Demographics come out first, by pattern, never by a model.**
Name, NRIC, DOB, phone, address, policy number and insurer are pulled out of the
paste with regexes and shown as editable fields. They are then copied onto the
form deterministically. A model asked to do the splitting would have read the
patient's name *before the dictionary that redacts the name existed* — the
ordering is the privacy model, not a preference.

The parser refuses more than it finds, on purpose. A date of birth is never
taken from unlabelled prose (a clinical note is nothing but dates). A name is
never guessed at all. A shape that appears twice — the clinic's own phone number
under the doctor's signature — yields neither, and the panel says so and offers
both rather than showing a blank.

**2. Three redaction passes.**

| Pass | What it catches | Where it runs |
|---|---|---|
| 1 — dictionary | The demographics themselves: name in any ordering, NRIC with stray spaces, phone in any separator format, DOB in common renderings, address, policy number | Extension: **in the tab**. Website: on the server |
| 2 — pattern | Identifiers *nobody entered* — family members, other patients named in passing. NRIC/FIN, SG phone, email | Same, plus a **server-side backstop** on every request |
| 3 — sweep | Whatever the first two missed | An Anthropic call (see below) |

The shapes for passes 1 and 2 live in **one file read by both languages**
(`extension/privacy/patterns.json`), because two hand-maintained copies of a
regex is a leak whose tests all still pass.

**3. The sweep is itself a model call, and this is disclosed rather than
glossed.** Pass 3 sends the *already-redacted* text to Anthropic and asks what
survived. So it is part of the redaction mechanism rather than downstream of it,
and the honest claim is the one above: the model that **answers the form** never
sees identifiers. The sharp edge, stated plainly — a **name** has no shape, so
pass 2 cannot catch one, and a name the browser's pass 1 misses reaches Anthropic
in the sweep call. `tests/fixtures/redaction_corpus.json` tags those cases
`sweep_only` so the gap is recorded rather than hidden.

**4. On the extension path the token map never leaves the browser.** The panel
redacts and posts to `/map-redacted`, which takes no patient record at all —
there is nowhere on the server for one to land. The server redacts again as a
backstop and throws its own map away. The website's PDF path still posts the raw
note to `/map` and the server does the redacting; that is a real difference
between the two surfaces, not a rounding error.

**5. An unresolved redaction token can never reach a form.** If a token cannot be
mapped back to its value, the mapping layer blanks the value and forces the row
into review, and both PDF writers (`pdf_fill`, `overlay_fill`) refuse the fill
outright rather than printing `[PATIENT]` onto a claim.

**6. What persists, exactly.** One thing: the **form bank** — *blank* insurer
forms doctors upload, and the schemas derived from them. That is a published
document the insurer hands to anyone who asks, plus a description of where its
boxes are. It exists because reading a form costs a model call per page and the
answer is identical for every doctor who ever sends in that same file. A PDF
that already has answers in it is somebody's completed claim and is refused for
banking outright (`form_bank.intake_guard`); `tests/test_upload_route.py` asserts
such an upload reaches storage as zero files.

**Data residency, stated because it is a real limitation.** Both model calls run
on the Anthropic first-party API, which offers no Singapore region — the API
accepts only `us` and `global`. Pinning the Vercel function to `sin1` means the
raw paste does not leave Singapore *on its way to the server*; the call to
Anthropic is the hop that exits the region. In-region inference would need
Amazon Bedrock `ap-southeast-1`. The privacy policy discloses the transfer, and
says outright that PDPA comparable-protection terms are not yet in place.

---

## Forms it knows

Five real insurer forms ship with hand-authored schemas — the ones the pilot
practice sees most:

| Form | Fields | How it fills |
|---|---|---|
| AIA — Group Hospital & Surgical claim | 24 | `acroform` (the PDF's own boxes) |
| AIA — Part II Medical Report (attending doctor) | 96 | `overlay` (stamped onto a flat scan, 7 pages) |
| Great Eastern — Group Hospital & Surgical claim | 15 | `acroform` |
| Prudential — Accident/Hospitalisation medical report | 29 | `overlay` |
| Henner — Prior agreement application (hospitalisation) | 17 | `overlay` |

**But a schema is not required.** Any blank insurer PDF can be uploaded and read
into a schema on the spot: the PDF's own AcroForm boxes where it has them, and
**rendered pages read by the model** where it does not — which covers the
majority of real forms, since five of the seven insurer PDFs in this repo are
pure scans with no fields and no text layer. On a web form the extension maps
every question on the page whether a schema exists or not; a matching schema
only makes the answers *sharper*, never decides whether a question is attempted.

---

## Status

| | |
|---|---|
| **Backend** | Live at `api.breezefill.com`, Vercel `sin1`, stateless |
| **Website** | Live at `breezefill.com` — landing, a backend-free demo at `#/demo`, the PDF claim UI at `#/app` |
| **Extension** | `0.3.0` in this repo. The Chrome Web Store listing is public but serves `0.2.1`; `#/get` hands out the current build directly until the `0.3.0` review clears |
| **Tests** | **1,138 passing** — 566 backend, 467 extension, 105 website. All three suites run offline; every model call is stubbed |
| **CI** | `.github/workflows/tests.yml` runs all three on every push and PR. It reports; it does not yet gate the deploy |
| **Pricing** | SGD 200/month per clinic, through Stripe. `/checkout` and `/licence/claim` are built; the licence gate on the mapping routes is opt-in via `FORMFILL_REQUIRE_LICENCE` |
| **Pilot** | One Singapore GP practice |

**What is genuinely unproven, stated rather than buried:** the extension has
been run end to end in Chrome, but **never against a live insurer portal** — the
wizard, repeating-entry and option-handling mechanisms are exercised against a
synthetic fixture built from a verbal description of the real form. And on the
vision path, *whether the model locates boxes accurately on a real scanned
insurer form* has not been established; every test there feeds a stubbed client.
`POST /forms/{id}/proof` exists so a human can check that by eye.

---

## Running it

**Prerequisites:** Python 3.11+, Node.js 20+, and an `ANTHROPIC_API_KEY`.

```bash
# Backend
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
export ANTHROPIC_API_KEY="sk-ant-..."
.venv/bin/python -m uvicorn main:app --app-dir backend --port 8000

# Website (expects the backend on :8000)
cd frontend && npm install && npm run dev      # http://localhost:5173

# Extension
# chrome://extensions -> Developer mode -> Load unpacked -> select extension/
# Reload it after every change; reopen the side panel and reload the insurer tab too.
# Point it at a local backend via the panel's Advanced -> Backend URL
# (visible on unpacked installs only).
```

Without the key, `POST /map` returns `503` rather than failing obscurely.

### Tests

Three suites, three runners, all offline — no API key needed for any of them:

```bash
.venv/bin/python -m pytest -q     # backend  (566)
npm test                          # extension (467), from the repo root
cd frontend && npm test           # website  (105)
```

Coverage includes an adversarial redaction corpus run against **both** the
Python and the JavaScript implementations, a golden set of synthetic clinical
notes asserting no identifier survives, PDF fill round-trips, and the full API
flow with the model stubbed. Repo fixtures are synthetic only — never paste a
real note into one.

### Configuration

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | Required for mapping, the sweep, and reading uploaded forms |
| `FORMFILL_MAPPING_MODEL` | `claude-opus-5` | Maps the note onto the form's fields |
| `FORMFILL_SWEEP_MODEL` | `claude-opus-5` | Redaction pass 3. Top-tier on purpose — it is the last line of defence |
| `FORMFILL_DERIVE_MODEL` | `claude-opus-5` | Reads an uploaded fillable PDF into a schema |
| `FORMFILL_VISION_MODEL` | `claude-opus-5` | Locates the boxes on an uploaded scan. Naming a box wrongly puts a value in the wrong box on a signed form — change this for cost, never for speed |
| `FORMFILL_DISABLE_SWEEP` | unset | `1` skips redaction pass 3 |
| `FORMFILL_INFERENCE_GEO` | unset | Passed through to the API, which accepts only `us` and `global` |
| `FORMFILL_SHOW_INTERNAL` | unset | `1` offers internal test schemas in `GET /forms`. Never set this where a doctor works |
| `FORMFILL_ALLOWED_ORIGINS` | — | Comma-separated CORS allowlist for the website. Unneeded when one origin serves both the site and the API |
| `FORMFILL_REQUIRE_LICENCE` | unset | Turns the subscription gate on. Fails **closed** — a missing secret refuses every request rather than opening the gate |
| `FORMFILL_LICENCE_SECRET` | — | Signs and verifies licence tokens. Rotating it invalidates every token at once, which is the only revocation there is |
| `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID` | — | Checkout. Without the price id, `/checkout` returns `503 Subscriptions are not configured` rather than opening a session |
| `BLOB_READ_WRITE_TOKEN` | unset | Backs the form bank. Absent, it degrades to `NullBank` and every upload re-derives — visible in `GET /health` |
| `VITE_API_URL` | `http://localhost:8000` | Backend URL baked into the website at build time |
| `VITE_STRIPE_PAYMENT_LINK` | unset | Stripe payment link for the pricing card |

---

## Repository layout

```
extension/            Chrome MV3 side panel. No content_scripts, no host
                      permissions, no `tabs` — it never learns what site it
                      is on until the doctor clicks the icon
  panel/              The doctor's surface. Progressive steps; the claim lives
                      in memory only. chrome.storage holds the licence key and
                      nothing else
  privacy/parse.js    Paste -> demographics, in the tab, patterns only
  privacy/redact.js   Redaction passes 1 and 2. The token map stays here
  privacy/patterns.json   The shapes — read by BOTH languages. Edit once
  fill/locate.js      Scores schema fields against live controls. TIE_MARGIN,
                      MIN_MATCHED and MIN_MATCH_RATE all live here
  fill/apply.js       Writes values. Never overwrites, never submits
  learn/dump.js       Label resolution + scrubber, for authoring web schemas
backend/              FastAPI. Every route stateless about patients
  main.py             All routes
  demographics.py     Paste -> demographic fields. Patterns only, never a model
  redaction.py        The three passes
  mapping.py          The structured-output call, FormSchema/FormField, assembly
  form_intake.py      Uploaded blank PDF -> schema, from its AcroForm boxes
  vision_intake.py    Uploaded scan -> schema, by looking at rendered pages
  note_intake.py      Uploaded note PDF -> text. Extracts and stops
  form_bank.py        The one thing that persists. Blank forms, keyed by hash
  pdf_fill.py         AcroForm filling (pypdf) + a field-dump CLI
  overlay_fill.py     Stamping values onto flat scans
  schemas/*.json      One schema per curated form
frontend/src/         Landing, Demo (talks to nothing), ClaimApp at #/app
forms/                The source PDFs. scans_unsupported/ holds the flat ones
scripts/              Overlay calibration, logo assets, sample form generator
tests/                pytest. Fully offline
```

---

## API

Every route is stateless about patients. `‡` marks the routes behind the
subscription gate when `FORMFILL_REQUIRE_LICENCE` is on.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/forms` | The curated schemas. Uploaded forms are deliberately absent — one clinic's upload is not offered to another |
| `POST` | `/forms/known` | "Have you read this form before?", answered from a SHA-256 with no upload. 2–3 ms, flat across file size. A 404 means no, and the caller follows with the real upload |
| `POST` | `/forms/upload` ‡ | A blank insurer PDF in, a mappable schema out. AcroForm boxes where the PDF has them, rendered pages read by the model where it does not. Refuses a PDF that already carries answers |
| `POST` | `/forms/{id}/proof` | The blank form with every box stamped with its own field id. The review step for geometry, and the only check a doctor can make on a form read from a scan |
| `POST` | `/notes/extract` | A consultation note that arrived as a PDF, as text. It extracts and stops — no redaction, no parse, no model |
| `POST` | `/parse` | Split one pasted block into demographic fields. Patterns only, nothing stored |
| `POST` | `/map` ‡ | Redact + map against a named schema. **The website's route** — it accepts an unredacted note |
| `POST` | `/map-redacted` ‡ | **The extension's route.** Takes no patient record: the panel redacted in the tab and kept the token map, so the identifiers are never sent |
| `POST` | `/map-live` ‡ | The same shape but accepting an unredacted note. No shipping code calls it. `422` when nothing on the page is labelled, `413` when there are more questions than one call can carry |
| `POST` | `/forms/{id}/pdf` | Fill and return the PDF. Send every field — nothing is remembered from the mapping call. For an uploaded form, send the schema and the blank PDF back too |
| `POST` | `/checkout` | Opens Stripe Checkout for the one plan. Takes no arguments: price, quantity and return address are all decided server-side |
| `POST` | `/licence/claim` | A paid Stripe session in, a signed licence token out. The server asks Stripe whether the session was really paid before signing |
| `GET` | `/health` | Liveness, loaded form count, extension floor, and which form bank is in use — `"NullBank"` means nothing is being cached |
| `GET` | `/download/breezefill-extension.zip` | The extension, zipped from the running source, so a download is never older than the server serving it |

`/docs`, `/redoc` and `/openapi.json` are **public in production**. They expose
no data, only the API's shape — but that shape now includes the licence and
checkout routes. Disabling them is one argument to `FastAPI(...)`.

---

## Adding an insurer form

**Most of the time you do not.** A doctor uploads the blank form at `#/app` and
the server works out what it is: a hand-authored schema when the file is one
this repo already describes (matched on the PDF's own bytes), the form bank when
somebody has sent that form in before, and a fresh read when nobody has.

Two things to expect from a form read that way:

- **A messier field list than a hand-authored schema.** Great Eastern's own GHS claim carries 143 raw AcroForm fields where the curated schema has 15, and names them things like `undefined_2` and four separate `Day` boxes. What each is for is printed on the page beside it, which is what the intake reads.
- **Geometry nobody measured**, if the form was read from a scan. Check it with `POST /forms/{id}/proof`, which stamps every box with its own field id onto the form itself. The website offers this automatically for scanned forms.

**Hand-author a schema when a form is worth doing properly:**

1. Drop the insurer's fillable PDF into `forms/`.
2. Dump its field names and checkbox export values:
   ```bash
   .venv/bin/python backend/pdf_fill.py forms/your_form.pdf
   ```
3. Write a JSON schema in `backend/schemas/`, mapping each PDF field to either a demographic (`"source": "demographics.full_name"`) or a model-extracted field (`"source": "llm"` plus a `description`). The `description` is the instruction the model follows — write it the way you would brief a colleague filling in the form.
4. Restart the backend. The form appears in `GET /forms`, and a doctor who uploads that same file gets your schema rather than a derived one.

**For a flat scan**, never eyeball the coordinates. `scripts/calibrate_overlay.py`
renders a labelled point grid, and `--proof` stamps every box with its field id.
The embedded page scan does not fill the mediabox, so boxes measured off an
extracted page image are systematically ~30pt out.

**For a web form**, no schema is needed to start filling. To write one, take a
learn-mode dump of the page (`extension/learn/dump.js`) and author from that —
and author the labels from **the page's own wording**, not the equivalent PDF's.
The join between schema fields and live controls compares words rather than
meaning, so "Date of first consultation" does not match "7. When did the patient
first consult you". The control still gets filled, just without the sharper
instruction.

A synthetic sample form (`dev_sample_v1`) ships so the pipeline can be exercised
without any real insurer form; regenerate its PDF with
`python scripts/make_dev_form.py`.

---

## Limitations

- **Three fill targets, and a schema declares which.** `acroform` writes into a fillable PDF's own fields, `overlay` stamps text at coordinates onto a flat scan, and `web` fills an insurer's page in place through the extension. A `web` schema has no PDF, so there is nothing to download.
- **A form read from a scan has geometry no human measured.** Obvious nonsense is refused, but a box fifteen points too high produces a sensible answer printed across the question above it — and the review screen renders that exactly like a correct one. `POST /forms/{id}/proof` is the check.
- **Nothing survives a request.** Losing the browser tab mid-review means starting the claim again, because the server has no copy to resume from. That is the retention model working, not a gap in it.
- **Inference is not in-region.** See the data-residency note above. If your regulator requires it, point the model configuration at a regional endpoint before processing real patient data.
- **Some fields are skipped on purpose.** Great Eastern's day/month/year triplet boxes, ambiguous Yes/No checkbox pairs, the tooth-number diagram on AIA's dental question, and the doctor's own signature and signing date. A pre-printed date that disagrees with the signature date is worse than a blank.
- **BreezeFill assists with form completion.** The reviewing doctor remains responsible for the accuracy of every submitted form.
