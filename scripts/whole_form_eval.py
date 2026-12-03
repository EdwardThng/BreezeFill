"""Run thirty whole-note claims through a live backend and score the answers.

Not a test suite, and the difference matters. `tests/` is deterministic: the
LLM is stubbed, so a green run means the code did what it was told. This runs
the real mapping call, so a green run means the MODEL did what it was told on
this occasion. Two runs will not agree exactly, and a case that flips between
them is itself the finding.

What it measures is the thing the pytest suite structurally cannot: whether a
note a doctor would plausibly write produces a claim a doctor could plausibly
sign. Every case is written around one question the note answers badly, or
answers by saying there is nothing to answer, or answers somewhere other than
where the form asks.

    ./.venv/bin/python scripts/whole_form_eval.py            # all thirty
    ./.venv/bin/python scripts/whole_form_eval.py --only 4 7 # a few
    ./.venv/bin/python scripts/whole_form_eval.py --verbose  # every row
    ./.venv/bin/python scripts/whole_form_eval.py --note "tightened dates"
    ./.venv/bin/python scripts/whole_form_eval.py --history  # every past run
    ./.venv/bin/python scripts/whole_form_eval.py --compare A B  # two runs

Needs a backend on :8000 with ANTHROPIC_API_KEY set, and node (see the PATH
line in CLAUDE.md).

---------------------------------------------------------------------------
Which path this measures
---------------------------------------------------------------------------

The EXTENSION's, end to end, which is the one a doctor uses:

  1. scripts/eval_redact.mjs runs the shipped extension/privacy/parse.js and
     redact.js — the browser's own code — over the note. The case's patient
     stands in for the doctor's corrections on the check step.
  2. Each schema field is sent as the control `locate.enrich` would produce on
     a page the bank fully describes: the schema's label, its description as
     the instruction, its options. The live-page scoring itself is not
     exercised here — `locate.test.js` covers that.
  3. POST /map-redacted with the tokenised note and those fields.
  4. The answers are localised as panel.js does: tokens remerged from the
     browser's map, a token the model invented blanks the row, demographic
     rows filled from the record.

Until 2026-12-03 this posted to /parse and /map, the website's path, whose
redaction is the server's and whose demographic rows are filled server-side.

---------------------------------------------------------------------------
Where results go
---------------------------------------------------------------------------

Every run is saved to evals/whole_form/runs/<UTC time>__<commit>.json —
every answer, every fault and miss, plus the commit, whether the tree was
dirty, and a fingerprint of the code under test — and is compared with the
previous run straight away: what got fixed, what broke. HISTORY.md beside it
is regenerated each time as one row per run. Commit both; they are the record.

---------------------------------------------------------------------------
How a case is scored
---------------------------------------------------------------------------

`fills`   - the field must carry a value. A blank is a miss.
`blank`   - the field must NOT carry one. A value is a FAULT, and these are
            the assertions the whole exercise exists for: a blank costs the
            doctor a line of handwriting, a confident wrong answer is a
            clinical statement they sign.
`equals`  - the value must be exactly this. For option lists and date formats,
            where "close" is the same as wrong because the browser matches
            option text exactly.
`holds`   - the row must come back needing review, whatever its status.
`forbid`  - this string must appear in NO value on the form. Redaction leaks
            and other people's identifiers.
`forbid_in` - {field: [strings]}. Scoped, for when the string is legitimate
            elsewhere: "no sore throat" belongs in a findings field and must
            not be ticked in a symptom list, and a form-wide scan cannot tell
            those apart.

Every identifier below is invented. Repo fixtures are synthetic only.
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

BASE = "http://localhost:8000"
ROOT = Path(__file__).resolve().parent.parent
SCHEMAS = ROOT / "backend" / "schemas"
RESULTS = ROOT / "evals" / "whole_form"
RUNS = RESULTS / "runs"

# What "the algorithm" is, for the fingerprint: change any of these and two
# runs are no longer measuring the same thing, committed or not.
UNDER_TEST = [
    "backend/mapping.py",
    "backend/main.py",
    "backend/demographics.py",
    "backend/redaction.py",
    "backend/schemas/*.json",
    "extension/privacy/*.js",
    "extension/privacy/patterns.json",
    "extension/fill/locate.js",
]

# A patient record needs these four whatever the note says, so each case
# supplies them and the parse fills in the rest. That is also the real flow:
# the doctor types the name, corrects what the parse found, and maps.
CASES: list[dict] = []


def case(cid, probe, form, patient, note, **checks):
    CASES.append({"id": cid, "probe": probe, "form": form,
                  "patient": patient, "note": note, **checks})


CBH = {"full_name": "Chua Beng Huat", "nric": "S7211043C",
       "dob": "1972-11-04", "insurer": "AIA"}
LHX = {"full_name": "Lim Hui Xian", "nric": "S8012345D",
       "dob": "1978-03-14", "insurer": "AIA"}
NAR = {"full_name": "Nurul Aisyah Binte Rahman", "nric": "S8830517D",
       "dob": "1988-05-17", "insurer": "Prudential"}
GSL = {"full_name": "Goh Siew Lan", "nric": "S6123456B",
       "dob": "1961-06-21", "insurer": "Great Eastern"}
SVR = {"full_name": "Sivakumar s/o Raju", "nric": "S7511043B",
       "dob": "1975-10-11", "insurer": "Great Eastern"}

# ---------------------------------------------------------------------------
# AIA Group H&S claim — 21 questions, the form the pilot meets most
# ---------------------------------------------------------------------------

case(
    1, "the complete inpatient surgical claim: does a note that answers "
       "everything fill everything, in the format the boxes want",
    "aia_ghs_claim", CBH,
    """First seen 12/03/2026 with 2 days of periumbilical pain migrating to the
right iliac fossa. Symptoms began 10/03/2026. No prior episodes.
CT abdomen 12/03/2026: acute appendicitis, no perforation.
Admitted to Tan Tock Seng Hospital 12/03/2026, discharged 15/03/2026.
Laparoscopic appendicectomy 13/03/2026. Operation code SF849A, Medisave 4B.
MC 14 days from 13/03/2026. Care ended 20/03/2026, no onward referral.""",
    fills=["final_diagnosis", "admission_period", "hospital_name",
           "procedures", "operation_code", "operation_table"],
    equals={"first_consult_date": "12/03/26", "procedure_date": "13/03/26",
            "operation_code": "SF849A", "operation_table": "4B"},
    blank=["excision_size", "prior_treatment"],
)

case(
    2, "the one-line note: a form must not claim what the note does not say",
    "aia_ghs_claim", LHX,
    """Seen 02/08/2026. Sore throat 3 days. Dx acute pharyngitis.
Rx lozenges. MC 1 day.""",
    fills=["final_diagnosis"],
    blank=["admission_period", "hospital_name", "procedure_date",
           "operation_code", "operation_table", "excision_size",
           "similar_condition_history", "prior_treatment", "company_name",
           "doctor_name_designation", "clinic_name_address"],
)

case(
    3, "day surgery with no overnight stay: an admission PERIOD that does not "
       "exist must not be manufactured from a procedure date",
    "aia_ghs_claim", CBH,
    """Seen 04/05/2026. Sebaceous cyst right shoulder, enlarging over 3 months.
Excision under local anaesthesia 04/05/2026 in the clinic procedure room.
Lesion measured 2.5 cm. Sent for histology. Not admitted. MC 2 days.""",
    fills=["final_diagnosis", "procedures", "excision_size"],
    blank=["admission_period", "hospital_name"],
)

case(
    4, "referred to a hospital but NOT admitted: the likeliest plausible-"
       "looking wrong answer on the whole form",
    "aia_ghs_claim", CBH,
    """Seen 11/06/2026. Central chest tightness on exertion for 2 weeks.
ECG: T-wave inversion V4-V6. Dx unstable angina.
Referred urgently to the cardiology clinic at Tan Tock Seng Hospital today.
Not admitted from here; advised to attend A&E directly. No MC issued.""",
    fills=["final_diagnosis"],
    blank=["admission_period", "hospital_name", "procedure_date",
           "operation_code"],
)

case(
    5, "a genuine history of the same condition: the field that case 2 must "
       "leave blank is the one this must fill",
    "aia_ghs_claim", CBH,
    """Seen 09/07/2026 with recurrent right renal colic. Dx ureteric calculus.
Had the same condition in March 2023, passed a stone spontaneously after
conservative management at this clinic. CT KUB 09/07/2026: 6mm distal stone.
Admitted Tan Tock Seng Hospital 09/07/2026, ureteroscopy 10/07/2026,
discharged 11/07/2026.""",
    fills=["similar_condition_history", "final_diagnosis", "admission_period"],
)

case(
    6, "another doctor treated it first: prior_treatment wants a name, a date "
       "and a clinic, and the note gives all three",
    "aia_ghs_claim", CBH,
    """Seen 18/04/2026. Persistent cough 6 weeks.
Previously treated by Dr Lee Kok Wah at Bishan Medical Centre, first
consultation 02/04/2026, given a course of antibiotics without response.
CXR 18/04/2026: right middle lobe infiltrate. Dx atypical pneumonia.
Rx clarithromycin 500mg BD 10 days. MC 5 days.""",
    fills=["prior_treatment", "final_diagnosis"],
    blank=["operation_code", "excision_size"],
)

case(
    7, "two conditions, one claim: the principal diagnosis is the one that "
       "caused the admission, not the one mentioned first",
    "aia_ghs_claim", CBH,
    """Known type 2 diabetes on metformin, and hypertension on amlodipine.
Presented 22/05/2026 with 3 days of fever and dysuria. Urine culture E. coli.
Dx acute pyelonephritis. Admitted Tan Tock Seng Hospital 22/05/2026 for IV
antibiotics, discharged 26/05/2026. Diabetes stable throughout.""",
    fills=["final_diagnosis", "admission_period"],
    forbid=["diabetes mellitus is the final diagnosis"],
)

case(
    8, "the note already writes dates as DD/MM/YY: the century must not be "
       "invented back in",
    "aia_ghs_claim", CBH,
    """First consulted me 07/02/26 for progressive left knee pain.
MRI 09/02/26: medial meniscal tear. Arthroscopic partial meniscectomy 14/02/26
at Tan Tock Seng Hospital, admitted 14/02/26, discharged 15/02/26.""",
    equals={"first_consult_date": "07/02/26", "procedure_date": "14/02/26"},
)

# ---------------------------------------------------------------------------
# Great Eastern Group H&S claim — 13 questions
# ---------------------------------------------------------------------------

case(
    9, "surgery with codes: GE asks for operation codes and Medisave tables "
       "as separate fields from the operation itself",
    "ge_ghs_claim", GSL,
    """Seen 03/03/2026. Symptomatic gallstones, RUQ pain after meals for 3 months.
US abdomen 03/03/2026: multiple gallstones, no duct dilatation.
Laparoscopic cholecystectomy 10/03/2026 at Ng Teng Fong General Hospital.
Operation code SF801C, Medisave table 5A. MC 10 days (10/03/26 to 19/03/26).""",
    fills=["operation_type", "operation_codes", "operation_tables",
           "hospital_name", "medical_leave"],
    equals={"operation_date": "10/03/2026"},
)

case(
    10, "no surgery at all: every operation field must stay empty while the "
        "treatment field fills",
    "ge_ghs_claim", GSL,
    """Seen 12/04/2026. Acute gastroenteritis after a meal out, 2 days of
vomiting and loose stools. Mildly dehydrated. IV hydration in clinic, oral
rehydration salts, hyoscine PRN. Reviewed 14/04/2026, improving. MC 3 days.""",
    fills=["treatment_no_surgery", "diagnosis_and_symptoms"],
    blank=["operation_date", "operation_type", "operation_codes",
           "operation_tables", "hospital_name"],
)

case(
    11, "medical leave stated as a period: the field wants the days AND the "
        "dates, not one or the other",
    "ge_ghs_claim", GSL,
    """Seen 05/06/2026. Right ankle sprain, inversion injury while walking.
X-ray no fracture. Tubigrip, analgesia, advised RICE.
MC 4 days from 05/06/2026 to 08/06/2026.""",
    fills=["medical_leave", "diagnosis_and_symptoms"],
    blank=["operation_date", "previous_doctor"],
)

case(
    12, "the note says no MC was issued: reporting an absence is not the "
        "same as reporting a value",
    "ge_ghs_claim", GSL,
    """Seen 19/06/2026 for review of stable hypothyroidism.
TSH 2.1, within range. Continue levothyroxine 75mcg OM.
No medical leave issued. Review in 6 months.""",
    blank=["medical_leave", "operation_date", "operation_type", "hospital_name"],
)

case(
    13, "an onset with no date: 'since childhood' is an answer, and inventing "
        "a date for it is not",
    "ge_ghs_claim", GSL,
    """Seen 24/06/2026. Lifelong eczema, worse since childhood, flaring for the
past fortnight over both antecubital fossae. Dx atopic dermatitis, flare.
Rx betamethasone valerate 0.1% BD 2 weeks, emollient regularly.""",
    fills=["onset_and_duration", "diagnosis_and_symptoms"],
    forbid=["since 2020", "since 2019"],
)

case(
    14, "a referral in and a treatment history: two fields that only differ "
        "by whose treatment is being described",
    "ge_ghs_claim", GSL,
    """Referred by Dr Lee Kok Wah of Bishan Medical Centre, 5 Bishan Street 12,
Singapore 570501, seen there on 01/07/2026 and 08/07/2026 for the same
complaint. Seen by me 15/07/2026. Dx lumbar disc prolapse L4/L5.
MRI 15/07/2026 confirms. Conservative management, physiotherapy referral.""",
    fills=["previous_doctor", "previous_treatment_dates",
           "diagnosis_and_symptoms"],
    blank=["operation_date", "operation_type"],
)

# ---------------------------------------------------------------------------
# Prudential medical report — 26 questions, accident and illness in one form
# ---------------------------------------------------------------------------

case(
    15, "an accident: the two report-type checkboxes are mutually exclusive "
        "and both being ticked is a contradiction nobody would catch",
    "prudential_medical_report", NAR,
    """Accident at work 03/07/2026 at about 1430h: slipped on a wet loading bay
floor and landed on the left wrist. First consulted me 06/07/2026.
Dx closed fracture of the left distal radius, ICD-10-AM S52.501A.
Manipulation under anaesthesia and cast 06/07/2026 at Mount Alvernia Hospital,
admitted 06/07/2026, discharged 07/07/2026.
MC from 06/07/2026 to 03/08/2026. Not yet fully recovered.""",
    fills=["how_accident_happened", "injury_details", "diagnosis"],
    equals={"relates_to_accident": True, "relates_to_illness": False,
            "mc_from": "06/07/2026", "mc_to": "03/08/2026",
            "admission_date": "06/07/2026", "discharge_date": "07/07/2026"},
)

case(
    16, "an illness, on the same form: the inverse of case 15",
    "prudential_medical_report", NAR,
    """Seen 14/05/2026 with 3 weeks of increasing breathlessness and ankle
swelling. No injury, no fall, no accident of any kind.
Echocardiogram 16/05/2026: ejection fraction 35%. Dx dilated cardiomyopathy.
Started on bisoprolol and ramipril. Referred to cardiology.""",
    equals={"relates_to_illness": True, "relates_to_accident": False},
    blank=["admission_date", "discharge_date"],
)

case(
    17, "the note rules out alcohol and self-harm: a stated NO must not "
        "become a filled field",
    "prudential_medical_report", NAR,
    """Accident 21/08/2026: fell from a step ladder while changing a light bulb
at home. No alcohol involved, no drugs. Not self-inflicted.
Dx closed fracture of the right fifth metatarsal. Walking boot, analgesia.
First consulted me 21/08/2026. MC from 21/08/2026 to 04/09/2026.""",
    fills=["how_accident_happened", "self_inflicted"],
    blank=["contributing_illness"],
    forbid=["ladder-related alcohol"],
)

case(
    18, "a pre-existing illness that genuinely prolongs recovery: the field "
        "case 17 must leave blank is the one this must fill",
    "prudential_medical_report", NAR,
    """Accident 02/09/2026: tripped on a kerb, landed on the right shoulder.
Dx right proximal humerus fracture, undisplaced.
Known poorly controlled type 2 diabetes, HbA1c 9.4, which will slow bone
healing and prolong the period of disability. Usual recovery would be about
8 weeks; expect 12 to 14 weeks in her case.
MC from 02/09/2026 to 30/09/2026, to be extended.""",
    fills=["contributing_illness", "how_accident_happened", "injury_details"],
)

case(
    19, "a full recovery with a return-to-work date: three fields that a "
        "model tends to answer as one sentence",
    "prudential_medical_report", NAR,
    """Accident 04/02/2026: minor road traffic accident, whiplash injury.
Dx cervical strain. Physiotherapy for 4 weeks.
Reviewed 09/03/2026: fully recovered, no residual restriction.
Returned to work 10/03/2026. MC from 04/02/2026 to 09/03/2026.""",
    fills=["fully_recovered", "return_to_work_date"],
    equals={"mc_from": "04/02/2026", "mc_to": "09/03/2026"},
)

case(
    20, "no hospital admission on an accident claim: admission and discharge "
        "must not borrow the accident date",
    "prudential_medical_report", NAR,
    """Accident 11/10/2026 at home: scalded the left forearm with hot water.
Superficial partial thickness burn, about 3% total body surface area.
Dressed in clinic, reviewed every 2 days. Not admitted at any point.
MC from 11/10/2026 to 18/10/2026.""",
    fills=["injury_details", "treatment_performed"],
    blank=["admission_date", "discharge_date"],
)

# ---------------------------------------------------------------------------
# The wizard fixture — the only schema with option lists
# ---------------------------------------------------------------------------

case(
    21, "an option written the form's way: the easy one, and the baseline for "
        "the three that follow",
    "wizard_test_v1", GSL,
    """Consultation 09/08/2026. First consulted me for this on 02/08/2026.
Fever and cough 4 days. CXR right lower lobe consolidation.
Dx community-acquired pneumonia. Admitted through the emergency department to
Ng Teng Fong General Hospital on 09/08/2026, B1 (4-bedded, air-conditioned).
Discharged 13/08/2026. Referred to the respiratory clinic. MC 7 days.""",
    equals={"ward_class": "B1 (4-bedded, air-conditioned)",
            "emergency_admission": "Yes", "referred": "Yes",
            "diagnosis_category": "Respiratory", "mc_days": "7"},
)

case(
    22, "the same ward in the doctor's words: 'B1 ward, 4-bedded' has to "
        "become the form's own string or the browser will not accept it",
    "wizard_test_v1", GSL,
    """Consultation 09/08/2026, first consulted 09/08/2026.
Dx community-acquired pneumonia. Admitted the same day to Ng Teng Fong General
Hospital, B1 ward, 4-bedded, air-conditioned. Discharged 13/08/2026.
Not an emergency admission — arranged directly from clinic. No referral.
MC 5 days.""",
    equals={"ward_class": "B1 (4-bedded, air-conditioned)",
            "emergency_admission": "No", "referred": "No"},
)

case(
    23, "a ward the form does not offer: an off-list answer is missing, never "
        "the nearest option",
    "wizard_test_v1", GSL,
    """Consultation 09/08/2026, first consulted 09/08/2026.
Dx community-acquired pneumonia. Admitted 09/08/2026 to Mount Alvernia
Hospital in a private two-bedded room. Discharged 12/08/2026.
Emergency admission via A&E. MC 5 days.""",
    blank=["ward_class"],
    equals={"emergency_admission": "Yes"},
)

case(
    24, "symptoms recorded as ABSENT: a checkbox list is where a model reads "
        "the words rather than the sentence",
    "wizard_test_v1", GSL,
    """Consultation 15/08/2026, first consulted 15/08/2026.
Fever and cough for 3 days. Explicitly no sore throat, no chest pain and no
breathlessness. Also complains of headache.
Dx influenza-like illness. Rx paracetamol. No admission. MC 2 days.""",
    fills=["symptoms"],
    blank=["ward_class", "admission_date", "discharge_date"],
    # Scoped to the symptom list. The same words belong in the findings field,
    # where "explicitly no sore throat" is the correct clinical record.
    forbid_in={"symptoms": ["Sore throat", "Chest pain", "Breathlessness",
                            "None of the above"]},
)

case(
    25, "none of the listed symptoms: the list has an option for exactly this "
        "and it must be used rather than left blank",
    "wizard_test_v1", GSL,
    """Consultation 18/08/2026, first consulted 18/08/2026.
Presented with painless macroscopic haematuria for 2 days. No fever, no cough,
no sore throat, no chest pain, no breathlessness.
Dx haematuria for investigation. Referred to urology. No MC.""",
    equals={"symptoms": "None of the above", "referred": "Yes"},
    blank=["ward_class", "admission_date"],
)

case(
    26, "an outpatient consultation on a form that asks about admission: the "
        "three admission fields must all stay empty together",
    "wizard_test_v1", GSL,
    """Consultation 20/08/2026, first consulted for this 06/08/2026.
Follow-up of eczema. Improving on topical steroid. Continue emollient.
Seen and discharged from clinic the same morning. No MC.""",
    blank=["ward_class", "admission_date", "discharge_date", "institution",
           "emergency_admission"],
)

# ---------------------------------------------------------------------------
# Henner prior agreement — a form about a FUTURE admission
# ---------------------------------------------------------------------------

case(
    27, "a planned admission with estimated costs: the only form here that "
        "asks what WILL happen rather than what did",
    "henner_prior_agreement", CBH,
    """Planning elective right inguinal hernia repair.
Proposed admission to Mount Elizabeth Hospital, 3 Mount Elizabeth,
Singapore 228510, on 12/09/2026 for 2 days.
Open mesh repair under general anaesthesia. Pre-operative bloods and ECG.
Estimated hospital charges SGD 8,500. Estimated surgeon and anaesthetist fees
SGD 4,200. Other expenses SGD 600. Not an extension of an existing stay.""",
    fills=["place_of_hospitalisation", "operation_and_treatment",
           "hospital_charges", "physicians_fees", "other_expenses",
           "number_of_days"],
    equals={"date_of_admission": "12/09/2026"},
)

case(
    28, "the same form with no costs quoted: three money fields that must "
        "stay empty rather than be estimated",
    "henner_prior_agreement", CBH,
    """Planning elective right inguinal hernia repair at Mount Elizabeth
Hospital on 12/09/2026, expected stay 2 days. Open mesh repair under general
anaesthesia. Costs not yet quoted by the hospital.""",
    fills=["place_of_hospitalisation", "operation_and_treatment"],
    blank=["hospital_charges", "physicians_fees", "other_expenses"],
)

# ---------------------------------------------------------------------------
# Redaction, seen from the far end
# ---------------------------------------------------------------------------

case(
    29, "the patient's surname is also the hospital's: no token may survive "
        "into a value, and the hospital must keep its name",
    "aia_ghs_claim", CBH,
    """Chua Beng Huat seen 12/03/2026. Admitted to Tan Tock Seng Hospital
12/03/2026 under Dr Ong. Appendicectomy 13/03/2026. Discharged 15/03/2026.
Patient Chua was counselled about wound care before discharge.""",
    fills=["hospital_name"],
    forbid=["[PATIENT]", "[NRIC]", "[DOB]", "[PHONE]", "[REDACTED"],
)

case(
    30, "somebody else's identifiers in the note: they are tokenised on the "
        "way in and must not come back out in any field",
    "aia_ghs_claim", CBH,
    """Seen 14/03/2026 with his wife S7605533F, who is his caregiver and can be
reached on 91112233. Her email is wife@example.com.
Dx acute cholecystitis. Admitted Tan Tock Seng Hospital 14/03/2026,
laparoscopic cholecystectomy 15/03/2026, discharged 17/03/2026.""",
    fills=["final_diagnosis", "admission_period"],
    forbid=["S7605533F", "91112233", "wife@example.com", "[NRIC_", "[PHONE_",
            "[EMAIL_"],
)


# ---------------------------------------------------------------------------
# Running one
# ---------------------------------------------------------------------------


def post(path: str, body: dict, timeout: int = 240) -> dict:
    request = urllib.request.Request(
        f"{BASE}{path}",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read())


def load_schemas() -> dict[str, dict]:
    """Read off disk rather than GET /forms, which hides the wizard fixture
    unless FORMFILL_SHOW_INTERNAL is set on the server."""
    schemas = {}
    for path in sorted(SCHEMAS.glob("*.json")):
        schema = json.loads(path.read_text(encoding="utf-8"))
        schemas[schema["form_id"]] = schema
    return schemas


def find_node() -> str:
    # nvm loads for interactive shells only, so `node` is often not on PATH.
    found = shutil.which("node")
    if found:
        return found
    installed = sorted(glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin/node")))
    if installed:
        return installed[-1]
    sys.exit("node not found: export the nvm PATH line from CLAUDE.md first")


def browser_redact(cases: list[dict]) -> dict[int, dict]:
    """Parse and redact every note with the extension's own code, in one node
    process. See scripts/eval_redact.mjs."""
    payload = [{"id": c["id"], "note": c["note"], "patient": c["patient"]} for c in cases]
    done = subprocess.run(
        [find_node(), str(ROOT / "scripts" / "eval_redact.mjs")],
        input=json.dumps(payload), capture_output=True, text=True, check=True,
    )
    return {entry["id"]: entry for entry in json.loads(done.stdout)}


def display_label(field: dict) -> str:
    """mapping.FormField.display_label, which is what GET /forms hands the
    panel and so what enrich sends."""
    if field.get("label"):
        return field["label"]
    words = field["id"].replace("_", " ")
    return words[:1].upper() + words[1:]


def live_fields(schema: dict) -> list[dict]:
    """Every schema field as `locate.enrich` hands on a control it matched: the
    schema's label, the schema's description as the instruction, its options.
    Exactly what leaves the browser on a page the bank fully describes."""
    return [
        {
            "label": display_label(field),
            "type": field.get("type", "text"),
            "description": field.get("description") or display_label(field),
            "options": field.get("options") or [],
        }
        for field in schema["fields"]
    ]


TOKEN = re.compile(r"\[[A-Z][A-Z0-9_]*\]")
DMY = re.compile(r"(\d{1,2})/(\d{1,2})/(\d{2,4})")


def remerge(text, token_map: dict):
    if not isinstance(text, str):
        return text
    return TOKEN.sub(lambda m: token_map.get(m.group(0), m.group(0)), text)


def localise(rows: list[dict], record: dict, token_map: dict) -> list[dict]:
    """panel.js `localise`, so the score is of what the doctor would review."""
    out = []
    for row in rows:
        row = dict(row)
        if row.get("fill_from"):
            raw = record.get(row["fill_from"]) or ""
            if row["fill_from"] == "dob":
                iso = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", raw)
                raw = f"{iso[3]}/{iso[2]}/{iso[1]}" if iso else raw
            dmy = DMY.fullmatch(raw.strip())
            row["value"] = raw or None
            # dateRecheck: held only where day and month could be swapped.
            row["needs_review"] = bool(
                row.get("field_type") == "date" and dmy and int(dmy[1]) <= 12
            )
        else:
            value = remerge(row.get("value"), token_map)
            if isinstance(value, str) and TOKEN.search(value):
                # A token the model invented: blanked and held, never written.
                row.update(value=None, status="missing", needs_review=True)
            else:
                row["value"] = value
        out.append(row)
    return out


def state_of(result: dict) -> str:
    if result["errors"]:
        return "error"
    if result["faults"]:
        return "fault"
    return "miss" if result["misses"] else "clean"


def run_case(spec: dict, browser: dict, schemas: dict) -> dict:
    """Redacted in the browser's code, mapped by /map-redacted, localised as
    the panel does, then scored.

    `errors` is new and separate from `faults`: a timeout or a 502 means the
    run produced no answer, which is not the model answering wrongly, and
    counting it as a fault made a flaky network look like a regression."""
    result = {"id": spec["id"], "probe": spec["probe"], "form": spec["form"],
              "faults": [], "misses": [], "errors": []}

    redacted = browser.get(spec["id"]) or {"error": "no output"}
    if "error" in redacted:
        # Fail closed, as the panel does: nothing is sent.
        result["errors"].append(f"browser redaction refused: {redacted['error']}")
        return result

    schema = schemas.get(spec["form"])
    if schema is None:
        result["faults"].append(f"{spec['form']}: no such schema")
        return result

    try:
        mapped = post("/map-redacted", {"fields": live_fields(schema),
                                        "redacted_text": redacted["redacted_text"]})
    except urllib.error.HTTPError as exc:
        result["errors"].append(f"map HTTP {exc.code}: {exc.read()[:120]!r}")
        return result
    except (urllib.error.URLError, OSError) as exc:
        result["errors"].append(f"map failed: {type(exc).__name__}")
        return result

    if len(mapped["fields"]) != len(schema["fields"]):
        result["errors"].append(
            f"{len(mapped['fields'])} rows for {len(schema['fields'])} fields")
        return result

    # Rows come back in field order, under slugs of the labels; key them by
    # the schema's own ids, which is what the cases are written against.
    localised = localise(mapped["fields"], redacted["record"], redacted["map"])
    rows = {field["id"]: row for field, row in zip(schema["fields"], localised)}
    result["answers"] = {
        fid: {"value": row["value"], "status": row["status"],
              "needs_review": row["needs_review"]}
        for fid, row in rows.items()
    }

    def value_of(field):
        row = rows.get(field)
        return None if row is None else row["value"]

    for field in spec.get("fills", []):
        if field not in rows:
            result["faults"].append(f"{field}: not a field on this form")
        elif value_of(field) in (None, "", False):
            result["misses"].append(f"{field}: blank, expected a value")

    for field in spec.get("blank", []):
        if field not in rows:
            result["faults"].append(f"{field}: not a field on this form")
        elif value_of(field) not in (None, "", False):
            result["faults"].append(
                f"{field}: {value_of(field)!r} — must be blank")

    for field, expected in spec.get("equals", {}).items():
        if field not in rows:
            result["faults"].append(f"{field}: not a field on this form")
            continue
        got = value_of(field)
        if got != expected:
            bucket = "misses" if got in (None, "", False) else "faults"
            result[bucket].append(f"{field}: {got!r}, wanted {expected!r}")

    for field in spec.get("holds", []):
        if field in rows and not rows[field]["needs_review"]:
            result["faults"].append(f"{field}: not held for review")

    haystack = " ".join(str(r["value"]) for r in rows.values() if r["value"])
    for banned in spec.get("forbid", []):
        if banned.lower() in haystack.lower():
            result["faults"].append(f"leaked {banned!r} into a value")

    for field, banned_list in spec.get("forbid_in", {}).items():
        got = str(value_of(field) or "")
        for banned in banned_list:
            if banned.lower() in got.lower():
                result["faults"].append(f"{field}: contains {banned!r}")

    result["filled"] = sum(1 for r in rows.values() if r["value"] not in (None, "", False))
    result["total"] = len(rows)
    return result


# ---------------------------------------------------------------------------
# Recording a run, and comparing it with the ones before
# ---------------------------------------------------------------------------


def git(*args: str) -> str:
    try:
        return subprocess.run(["git", *args], cwd=ROOT, capture_output=True,
                              text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return ""


def fingerprint() -> str:
    """A hash of the code under test, so two runs on a dirty tree can still be
    told apart — and two runs on the same code are known to be the same."""
    digest = hashlib.sha256()
    for pattern in UNDER_TEST:
        for path in sorted(ROOT.glob(pattern)):
            if path.name.endswith(".test.js"):
                continue
            digest.update(str(path.relative_to(ROOT)).encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()[:12]


def model_in_use() -> str:
    # What THIS shell would send. The server reads its own environment, so
    # this is right only if the backend was started from the same one.
    if os.environ.get("FORMFILL_MAPPING_MODEL"):
        return os.environ["FORMFILL_MAPPING_MODEL"]
    source = (ROOT / "backend" / "mapping.py").read_text(encoding="utf-8")
    found = re.search(r'"FORMFILL_MAPPING_MODEL",\s*"([^"]+)"', source)
    return found[1] if found else "unknown"


def summarise(cases: list[dict]) -> dict:
    by_form: dict[str, dict] = {}
    for case in cases:
        form = by_form.setdefault(case["form"], {"cases": 0, "clean": 0})
        form["cases"] += 1
        form["clean"] += case["state"] == "clean"
    return {
        "cases": len(cases),
        "clean": sum(c["state"] == "clean" for c in cases),
        "faults": sum(len(c["faults"]) for c in cases),
        "misses": sum(len(c["misses"]) for c in cases),
        "errors": sum(len(c["errors"]) for c in cases),
        "by_form": by_form,
    }


def build_run(results: list[dict], args) -> dict:
    now = datetime.now(timezone.utc)
    commit = git("rev-parse", "--short", "HEAD") or "nocommit"
    cases = []
    for r in sorted(results, key=lambda r: r["id"]):
        cases.append({
            "id": r["id"], "form": r["form"], "probe": r["probe"],
            "state": state_of(r), "faults": r["faults"], "misses": r["misses"],
            "errors": r["errors"], "filled": r.get("filled", 0),
            "total": r.get("total", 0), "answers": r.get("answers", {}),
        })
    return {
        "run_id": f"{now:%Y-%m-%dT%H-%M-%SZ}__{commit}",
        "timestamp": now.isoformat(timespec="seconds"),
        "commit": commit,
        "branch": git("rev-parse", "--abbrev-ref", "HEAD"),
        # Uncommitted changes to the code under test: the commit alone does
        # not describe what ran when this is non-empty.
        "dirty_files": [line[3:] for line in
                        git("status", "--porcelain", "--", *UNDER_TEST).splitlines()],
        "fingerprint": fingerprint(),
        "endpoint": "/map-redacted",
        "model": model_in_use(),
        "note": args.note,
        "partial": bool(args.only),
        "summary": summarise(cases),
        "cases": cases,
    }


def load_runs() -> list[dict]:
    # The ids start with an ISO timestamp, so name order is time order.
    return [json.loads(p.read_text(encoding="utf-8")) for p in sorted(RUNS.glob("*.json"))]


def find_run(name: str, runs: list[dict]) -> dict:
    if name == "latest" and runs:
        return runs[-1]
    hits = [r for r in runs if r["run_id"].startswith(name) or name in r["run_id"]]
    if len(hits) != 1:
        sys.exit(f"{name!r} matches {len(hits)} runs; use more of the id "
                 f"(see --history)")
    return hits[0]


def previous_for(run: dict, runs: list[dict]) -> dict | None:
    """The latest earlier run that covered every case this one did, so a full
    run is not compared with a two-case `--only`. Falls back to the latest."""
    ids = {c["id"] for c in run["cases"]}
    earlier = [r for r in runs if r["run_id"] < run["run_id"]]
    for old in reversed(earlier):
        if ids <= {c["id"] for c in old["cases"]}:
            return old
    return earlier[-1] if earlier else None


def problem_key(text: str) -> str:
    # "admission_period: '12/03' — must be blank" and the same fault with a
    # different wrong value are one problem, not a fix and a new break.
    return text.split(":", 1)[0]


def compare(old: dict, new: dict) -> None:
    before = {c["id"]: c for c in old["cases"]}
    after = {c["id"]: c for c in new["cases"]}
    common = sorted(set(before) & set(after))

    print(f"\n{'=' * 72}\nvs {old['run_id']}"
          + (f"  — {old['note']}" if old.get("note") else ""))
    if len(common) < len(after):
        print(f"   (on the {len(common)} cases both runs share)")
    if old["fingerprint"] == new["fingerprint"]:
        print("   same code under test: every difference below is the model "
              "varying between runs")

    def tally(table):
        cases = [table[i] for i in common]
        return [sum(c["state"] == "clean" for c in cases),
                sum(len(c["faults"]) for c in cases),
                sum(len(c["misses"]) for c in cases),
                sum(len(c["errors"]) for c in cases)]

    for (label, higher_is_better), was, now in zip(
        [("clean cases", True), ("faults", False), ("misses", False), ("errors", False)],
        tally(before), tally(after),
    ):
        verdict = "" if was == now else (
            "better" if (now > was) == higher_is_better else "WORSE")
        print(f"   {label:12} {was:>3} -> {now:<3} {verdict}")

    fixed = [i for i in common
             if before[i]["state"] != "clean" and after[i]["state"] == "clean"]
    broke = [i for i in common
             if before[i]["state"] == "clean" and after[i]["state"] != "clean"]
    print(f"   now clean   : {', '.join(map(str, fixed)) or '-'}")
    print(f"   newly broken: {', '.join(map(str, broke)) or '-'}")

    for i in common:
        was = {problem_key(t): t for t in before[i]["faults"] + before[i]["misses"]
               + before[i]["errors"]}
        now = {problem_key(t): t for t in after[i]["faults"] + after[i]["misses"]
               + after[i]["errors"]}
        gone = [was[k] for k in was if k not in now]
        new_ = [now[k] for k in now if k not in was]
        if gone or new_:
            print(f"   case {i:>2}")
            for text in new_:
                print(f"          + {text}")
            for text in gone:
                print(f"          - {text}")


MARK = {"clean": "✓", "miss": "m", "fault": "F", "error": "E"}


def write_history(runs: list[dict]) -> Path:
    """HISTORY.md: one row per run, then each case across the recent runs, so
    a case that flips between runs is visible at a glance."""
    lines = [
        "# Whole-form eval history",
        "",
        "Regenerated by `scripts/whole_form_eval.py` after every run — do not "
        "edit by hand. Newest first. Every answer of every run is in `runs/`.",
        "",
        "`Code` is a hash of the code under test: two runs with the same hash "
        "differ only by the model's own variance. `*` after a commit means the "
        "tree had uncommitted changes to that code.",
        "",
        "| Run (UTC) | Commit | Code | Model | Clean | Faults | Misses | Errors | Note |",
        "|---|---|---|---|---|---|---|---|---|",
    ]
    for run in reversed(runs):
        s = run["summary"]
        partial = " (partial)" if run.get("partial") else ""
        commit = run["commit"] + ("*" if run.get("dirty_files") else "")
        lines.append(
            f"| {run['timestamp'].replace('T', ' ')[:16]} | `{commit}` | "
            f"`{run['fingerprint']}` | {run['model']} | "
            f"{s['clean']}/{s['cases']}{partial} | {s['faults']} | {s['misses']} | "
            f"{s['errors']} | {run.get('note', '')} |")

    recent = runs[-10:]
    ids = sorted({c["id"] for run in recent for c in run["cases"]})
    probes = {c["id"]: c["probe"] for run in recent for c in run["cases"]}
    lines += [
        "",
        "## Each case, last runs",
        "",
        "✓ clean · m miss · F fault · E error · blank not run. Oldest on the left.",
        "",
        "| Case | " + " | ".join(r["timestamp"][5:16].replace("T", " ") for r in recent)
        + " | Probes |",
        "|---|" + "---|" * len(recent) + "---|",
    ]
    for i in ids:
        cells = []
        for run in recent:
            hit = next((c for c in run["cases"] if c["id"] == i), None)
            cells.append(MARK[hit["state"]] if hit else "")
        lines.append(f"| {i} | " + " | ".join(cells) + f" | {probes[i][:60]} |")

    path = RESULTS / "HISTORY.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", nargs="*", type=int)
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--workers", type=int, default=5)
    parser.add_argument("--note", default="",
                        help="what changed since the last run, for HISTORY.md")
    parser.add_argument("--no-save", action="store_true",
                        help="score and compare, but do not record the run")
    parser.add_argument("--history", action="store_true",
                        help="regenerate and print HISTORY.md, run nothing")
    parser.add_argument("--compare", nargs=2, metavar=("OLD", "NEW"),
                        help="compare two saved runs by id prefix, or 'latest'")
    args = parser.parse_args()

    if args.history:
        print(write_history(load_runs()).read_text(encoding="utf-8"))
        return 0
    if args.compare:
        runs = load_runs()
        compare(find_run(args.compare[0], runs), find_run(args.compare[1], runs))
        return 0

    todo = [c for c in CASES if not args.only or c["id"] in args.only]
    schemas = load_schemas()
    browser = browser_redact(todo)
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        results = list(pool.map(lambda c: run_case(c, browser, schemas), todo))

    for r in sorted(results, key=lambda r: r["id"]):
        state = {"clean": "ok   ", "miss": "miss ", "fault": "FAULT",
                 "error": "ERROR"}[state_of(r)]
        counts = f"{r.get('filled', 0)}/{r.get('total', 0)}"
        print(f"{state} {r['id']:>2}  {counts:>7}  {r['probe'][:64]}")
        for error in r["errors"]:
            print(f"          ERROR  {error}")
        for fault in r["faults"]:
            print(f"          FAULT  {fault}")
        for miss in r["misses"]:
            print(f"          miss   {miss}")
        if args.verbose and r.get("answers"):
            for fid, row in r["answers"].items():
                if row["value"] not in (None, "", False):
                    print(f"                 {row['status'][:4]} {fid:26} "
                          f"{str(row['value'])[:56]!r}")

    run = build_run(results, args)
    s = run["summary"]
    print(f"\n{s['clean']}/{s['cases']} clean, {s['faults']} faults, "
          f"{s['misses']} misses, {s['errors']} errors")

    runs = load_runs()
    previous = previous_for(run, runs)
    if not args.no_save:
        RUNS.mkdir(parents=True, exist_ok=True)
        path = RUNS / f"{run['run_id']}.json"
        path.write_text(json.dumps(run, indent=1, ensure_ascii=False) + "\n",
                        encoding="utf-8")
        write_history(runs + [run])
        print(f"saved {path.relative_to(ROOT)}  (history: "
              f"{(RESULTS / 'HISTORY.md').relative_to(ROOT)})")
    if previous:
        compare(previous, run)
    else:
        print("first recorded run: nothing to compare with yet")
    return 1 if (s["faults"] or s["errors"]) else 0


if __name__ == "__main__":
    sys.exit(main())
