# To do

## Parse NRIC / FIN out of the notes on the PDF claim page

The PDF claim page (`/app`) asks only for the patient's name and date of birth
(2026-12-09). NRIC / FIN is no longer asked for, so it is no longer copied onto
the form or used as the pass-1 redaction dictionary.

It can be recovered easily: an NRIC has a fixed shape, and
`backend/demographics.py` (`POST /parse`, patterns only, never a model) already
reads it out of a pasted note. Run the notes through it on the claim page and
send the NRIC it finds, so the form's NRIC box fills again and pass 1 uses it.

The same parse would also give phone, address and policy number, which the
page stopped asking for at the same time.

Until then, what each one costs is not the same:

- **NRIC and phone** in the note are still redacted by pass 2's shape
  patterns; only the form's boxes come back blank.
- **Address and policy number have no pass-2 pattern.** Without them in the
  dictionary, one written in the note reaches the model unless the pass-3 AI
  sweep catches it (and the sweep is off under `FORMFILL_DISABLE_SWEEP`). This
  was already true whenever a doctor left those optional boxes blank; now it is
  true every time. Parsing them out of the notes closes it.
