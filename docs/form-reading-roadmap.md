# Form reading: what's built and what's next

How BreezeFill finds the answer boxes on an insurer form and fills them, and
which improvements are done versus still ideas. Last updated 2026-12-10.

## Status

| Idea | Status | What it does | Why it matters |
|---|---|---|---|
| Follow-up questions (`depends_on`) | **Done** (`claudia-3`, up to `4dea246`) | A follow-up such as "If yes, elaborate" names the question and answer that open it. The model is told; contradictions are held for the doctor, never blanked; the review page greys the follow-up while the parent says otherwise. Linked on AIA Group H&S 18a–e. | Stops details being written under a "No", and stops a "No" default hiding details the notes gave. |
| Ruled-line check on new scanned uploads | Not built | After the vision model proposes boxes, scan the page image and split or reject any box that crosses a printed line. | Catches the "one box over several cells" bug before a doctor sees it. Today only the repo's saved schemas are checked. **Smallest next step.** |
| Line detection to find boxes on scans | Not built | Find ruled boxes, digit squares and tick boxes with numpy (or OpenCV) instead of asking a model for coordinates; Claude only names each box. | Pixel-exact positions, same result every time. Mirrors the fillable-PDF path, where the file gives positions and Claude only names them. Moves numpy into the deployed app. |
| Reading the comb flag from fillable PDFs | Not built | Read the PDF's comb bit (`/Ff`) and `/MaxLen` so a row of digit squares is filled one character per square. | Today a comb field on an uploaded fillable PDF is treated as one ordinary box. |
| Claude-vs-Gemini comparison script | Not built | Send the AIA scan to both models and score them against the hand-measured schema (cells found, position error, boxes crossing a line). | Decides with evidence whether a second provider is worth it. Needs a Gemini key set in the shell, never pasted into chat. |
| Spotting "If yes" links automatically on uploads | Not built | The model reading a new blank form proposes `depends_on` links; broken links are dropped. | Uploaded forms get follow-up handling without a person writing the links. |
| "Circle one" answers | Not built | Draw an ellipse around the chosen printed word (Mr / Mrs / Ms). | New drawing code; today only text and ticks are written. |

## Known gaps in what's built

- The follow-up prompt rule has only been tested against a stubbed model; no real model call has been made locally (no API key).
- The PDF download writes whatever the doctor confirmed; it does not enforce follow-up links.
- The contradiction case ("No" plus details) is covered by tests but has not been clicked through in the browser.
