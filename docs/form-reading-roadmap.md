# Form reading: what's built and what's next

How BreezeFill finds the answer boxes on an insurer form and fills them, and
which improvements are done versus still ideas. Last updated 2026-12-10.

## Status

| Idea | Status | What it does | Why it matters |
|---|---|---|---|
| Follow-up questions (`depends_on`) | **Done** (`claudia-3`, up to `4dea246`) | A follow-up such as "If yes, elaborate" names the question and answer that open it. The model is told; contradictions are held for the doctor, never blanked; the review page greys the follow-up while the parent says otherwise. Linked on AIA Group H&S 18a–e. | Stops details being written under a "No", and stops a "No" default hiding details the notes gave. |
| Ruled-line check on new scanned uploads | Not built | After the vision model proposes boxes, scan the page image and split or reject any box that crosses a printed line. | Catches the "one box over several cells" bug before a doctor sees it. Today only the repo's saved schemas are checked. **Smallest next step.** |
| Line detection to find boxes on scans | **Chosen, in progress** — see [the design below](#line-detection-for-scanned-forms) | Find ruled boxes, digit squares, underlines and tick boxes with numpy instead of asking a model for coordinates; Claude only names each box. | Pixel-exact positions, same result every time. Mirrors the fillable-PDF path, where the file gives positions and Claude only names them. Moves numpy into the deployed app (approved 2026-12-10; OpenCV left out). |
| Reading the comb flag from fillable PDFs | Not built | Read the PDF's comb bit (`/Ff`) and `/MaxLen` so a row of digit squares is filled one character per square. | Today a comb field on an uploaded fillable PDF is treated as one ordinary box. |
| Claude-vs-Gemini comparison script | Not built | Send the AIA scan to both models and score them against the hand-measured schema (cells found, position error, boxes crossing a line). | Decides with evidence whether a second provider is worth it. Needs a Gemini key set in the shell, never pasted into chat. |
| Spotting "If yes" links automatically on uploads | Not built | The model reading a new blank form proposes `depends_on` links; broken links are dropped. | Uploaded forms get follow-up handling without a person writing the links. |
| "Circle one" answers | Not built | Draw an ellipse around the chosen printed word (Mr / Mrs / Ms). | New drawing code; today only text and ticks are written. |

## Known gaps in what's built

- The follow-up prompt rule has only been tested against a stubbed model; no real model call has been made locally (no API key).
- The PDF download writes whatever the doctor confirmed; it does not enforce follow-up links.
- The contradiction case ("No" plus details) is covered by tests but has not been clicked through in the browser.

## Line detection for scanned forms

**The code measures where the boxes are; the model only says what each box
is for.** This is the split the fillable-PDF path already has: there the file
states each box's position and Claude only names it. On a scan, line detection
stands in for the file.

### Why this method

| Method | Positions | Knows meaning | Cost | Why not on its own |
|---|---|---|---|---|
| **Hybrid (chosen)** | Exact, measured from pixels | Yes, via the model | One model call per page, as now | More code |
| Image model alone (today) | Estimated, often a few points off | Yes | Same | Merged the bank row's cells; nothing checks it |
| Gemini instead of Claude | Likely better estimates | Yes | New provider, key, privacy-policy change | Still estimated, still needs checking |
| Line detection alone | Exact | No | Free | Cannot tell "Diagnosis" from "for office use" |
| Document-AI service (Textract etc.) | Good | Partly | Paid per page, new vendor | Built for invoices, not insurer forms |
| A person fixes boxes on the proof sheet | As good as the person | Yes | Someone's time | A GP will not do it between patients |

### What it detects

| Input on the form | How it is found | How it is filled |
|---|---|---|
| Tick square | Small closed square, about 6–14 pt a side | ✓ in its centre |
| Answer cell | Larger closed rectangle of ruled lines | Text inside it |
| Row of digit squares | Adjacent equal cells sharing edges | One field, `comb: N`, one character per square |
| Underline ("Name: ____") | Horizontal line with no box around it | Text just above the line |
| Table cell | The grid of lines | One field per cell |
| Round tick circle, or blank space after a colon | Not found by lines; the model places it and the code checks the spot has no ink and crosses no line | As above |

### The steps

1. Render each page in grayscale (PyMuPDF, already deployed).
2. Detect candidates with numpy: tick squares, cells, combs, underlines. Each
   gets an exact position and a number.
3. Send Claude the page image with every candidate drawn and numbered on it,
   plus the list. It replies per question: label, description, type, options,
   which numbered boxes belong to it, and for a tick question which square is
   which option. **It cannot move a detected box**; it may add a missing one.
4. Check the reply in code:
   - a tick square claimed by two questions leaves both unanswered, never
     guessed;
   - a box the model added is dropped if it crosses a printed line or covers
     printed text;
   - a page where too few straight lines are found (crooked phone photo) falls
     back to today's model-only path, which the proof sheet then shows.
5. Save the result as an ordinary overlay schema. Nothing downstream changes.

### Worked example: AIA question 18c

The form prints "Dental / gum treatment? Yes ☐ No ☐" and beside it
"If yes, elaborate ______".

- **Detect:** two small closed squares about 9 pt wide become tick boxes #41
  and #42; a horizontal line with nothing above it becomes underline #43.
  Exact positions, no model.
- **Label:** Claude sees #41–#43 numbered on the page and answers: "Dental
  treatment?" is a checkbox with options Yes (#41) and No (#42); "If yes,
  elaborate" is text in #43, applying only when 18c is Yes.
- **Check:** #41 and #42 each belong to one question only. Had a square been
  claimable by two, 18c would be left unanswered.
- **Save:** `related_c` with options Yes/No and each option's square;
  `related_c_detail` at #43 with `depends_on: related_c = Yes`.
- **Fill:** notes say "tooth abscess, referred to dentist" → ✓ at the centre
  of #41, "tooth abscess" above line #43. Had the answer been No, the ✓ goes in
  #42 and the elaborate line is greyed and left empty.

### How it is measured

The hand-measured AIA Group H&S schema is the answer key: how many of its
cells, combs and tick squares detection finds, and how far each lands from the
hand-measured box. Detection is checked offline. The labelling step needs a
real model call and is untested until one is made with a key.
