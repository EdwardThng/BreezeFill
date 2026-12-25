<p align="center">
  <img src="assets/logo/website-logo-128.png" alt="BreezeFill" width="88" height="88">
</p>

<h1 align="center">BreezeFill</h1>

<p align="center">
  Turns a doctor's notes into a filled Singapore insurance claim form.
</p>

---

The doctor pastes their note. BreezeFill proposes an answer for every box on the
claim form and shows the sentence each answer came from. The doctor accepts or
corrects each one, then submits the form themselves.

BreezeFill never submits a form, never overwrites an answer already in a box,
and prefers a blank box to a guessed one.

## Two ways a claim arrives

| | Insurer web portal | Insurer PDF |
|---|---|---|
| Where the doctor works | Chrome extension side panel | `breezefill.com/#/app` |
| Where redaction runs | In the browser tab | On the server |
| Result | Values written into the insurer's page | A filled PDF to print and sign |

## Privacy

- Patient details (name, NRIC, date of birth, phone, address) are removed from the note before the model that answers the form sees it.
- A final redaction check is itself a Claude call, so a name missed earlier can reach Anthropic there.
- The extension and demo codes store nothing about a patient.
- PDF forms filled on the website by a signed-in account are saved to it until the doctor deletes them. The browser encrypts them first; the key is kept apart from the database (`FORMFILL_FORMS_SECRET`).
- The servers are in Singapore; the AI model runs outside it.

The full policy is at [breezefill.com/privacy](https://breezefill.com/privacy).

## Telemetry

None. No analytics, tracking or third-party scripts in the extension or the
website. Server logs record error types only, never note content.

## Quick start

```bash
pip install -r backend/requirements.txt
ANTHROPIC_API_KEY=sk-ant-... uvicorn main:app --app-dir backend --port 8000
```

Then load `extension/` in Chrome (`chrome://extensions` → Developer mode →
Load unpacked). Tests and the other commands are in
[`docs/commands.md`](docs/commands.md).

## Layout

```
BreezeFill/
├── extension/          Chrome side panel
│   ├── panel/          The doctor's screen
│   ├── privacy/        Parsing and redaction, in the browser
│   ├── fill/           Matches answers to the page's boxes and writes them
│   └── content/        The only code that touches the insurer's page
├── backend/            FastAPI server
│   └── schemas/        One schema per known insurer form
├── api/                Vercel entry point for the backend
├── frontend/           Website and the PDF claim app
├── forms/              Insurer PDFs
├── tests/              Backend tests
├── evals/              Whole-form mapping evaluations
├── scripts/            Calibration and asset tools
└── docs/               Commands, decisions, design notes
```

## Limitations

- Boxes on a scanned form are placed by the model. Check them with `POST /forms/{id}/proof`.
- Closing the tab mid-review loses the claim; the server keeps no copy.
- Some fields are skipped on purpose, including signatures and signing dates.
- The reviewing doctor is responsible for every submitted form.

## License

Copyright © 2026 Edward Thng. All rights reserved.

BreezeFill is proprietary software. No licence is granted to copy, modify,
distribute, or use any part of this repository without written permission
from the copyright holder. Using the extension is governed by the terms of a
BreezeFill subscription.

### Form review console

Open `/admin` on the FastAPI site. Configure `BREEZEFILL_ADMIN_PASSWORD` as a
server-side deployment secret (at least 32 characters) and connect a **private**
Vercel Blob store through `BLOB_READ_WRITE_TOKEN`. For local development, set
`BREEZEFILL_FORM_BANK_DIR` to a writable directory outside the served site.
An absent password or `BREEZEFILL_ADMIN_DISABLED=1` disables admin access.
Changing the password invalidates existing sessions. Apply deployment-secret
changes by redeploying.

The dashboard polls for arrivals every ten seconds. Historical PDF/mapping pairs
appear under Forms. A storage-incomplete notification can be retried by submitting
the original form again. For a blank-copy request, upload an administrator-confirmed
blank PDF from the notification. Automatic scan retention requires a byte-for-byte
match to a published blank original and a positive page check. Other scans need
administrator confirmation because rendered pages cannot reveal every byte in a PDF.
The doctor can continue using the mapping carried in their upload response while
a storage or review issue is outstanding.
