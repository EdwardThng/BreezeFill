# Whole-form eval results

Every run of `scripts/whole_form_eval.py` lands here. Commit the new files
after a run — they are the record of how the mapping has changed over time.

- **`HISTORY.md`**: start here. One row per run (clean cases, faults, misses),
  then a grid of each case across the last ten runs, so a case that flips
  between runs stands out.
- **`runs/<UTC time>__<commit>.json`**: everything about one run: every
  answer the model gave, every fault and miss, the commit, uncommitted changes
  to the code under test, and a fingerprint of that code.

Reading a run:

| Word | Means |
|---|---|
| clean | every check on the case passed |
| fault | a wrong value was written. The serious one: a doctor would sign it |
| miss | a value the note supports came back blank. Costs the doctor a line of typing |
| error | no answer at all (timeout, HTTP error). Not counted against the model |

```bash
./.venv/bin/python scripts/whole_form_eval.py --note "what you changed"
./.venv/bin/python scripts/whole_form_eval.py --history
./.venv/bin/python scripts/whole_form_eval.py --compare <old id prefix> latest
```

The model gives slightly different answers each run. If two rows share the same
`Code` hash, any difference between them is that variance and not your change.
All notes are synthetic.
