++**PDF case:**++
NoteAI should never edit this page.

**Form Ingest:**

1. Exported Form
   - Are there built in pdf fields?
     - yes:
       - locate pdf fields
       - an llm call per page:
         - input: an image of each page + each box's position and size
         - output: returns what each box means, returns 'already_filled' if a field is
     - no:
       - the whole scanned form check
2. Scanned Form
   - Can BreezeFill reliably measure this page’s boxes?”
     - yes: 
       - PyMuPDF renders the page. BreezeFill’s own code detects the boxes using NumPy
       - an llm call per page:
         - input: an image of each page + each box's position and size
         - output: json of returns what each box means
     - no:
       - an llm call per page:
         - input: an image of each page
         - output: returns each field’s label, description in a json (check output schema), returns 'already_filled' if a field is

**Prepare Answers:**

- Receive Clinical Note
  - redact name dob nric client side
  - skil filled fields
  - send redacted note to server side

- LLM call:
  - input: redacted clinical note + json output
  - output: filled
- Restore identifiers client side

**Prepare Preview:**

- Render page with field positions

