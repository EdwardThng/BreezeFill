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

Until then, an NRIC in the note is still redacted by pass 2's shape pattern;
only the form's NRIC box comes back blank.
