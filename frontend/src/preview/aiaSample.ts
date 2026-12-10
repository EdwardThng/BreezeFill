/**
 * TEMPORARY (with DevPreview.tsx) — a made-up claim on the real blank AIA
 * Group Hospital & Surgical form, so the form view can be seen without a
 * model call. The patient, company and every note are synthetic.
 *
 * Box positions are in the page images' own pixels (1075 × 1521), and were
 * checked by stamping them onto the pages.
 */
import type { FormPage, ReviewBox } from "../FormReview";
import page1 from "./aia_group_hs_claim_p1.jpg";
import page2 from "./aia_group_hs_claim_p2.jpg";

export const SAMPLE_PAGES: FormPage[] = [
  { src: page1, width: 1075, height: 1521 },
  { src: page2, width: 1075, height: 1521 },
];

export const SAMPLE_NOTES = `Name: Lim Wei Ling
NRIC: S8812345D
Date of birth: 14/02/1988
Sex: F
Mobile: 9123 4567
Company: Northwind Logistics Pte Ltd
Policy no.: GHS-204418

07/03/26 — Seen at clinic. C/o fever, sore throat and productive cough x 3/7. Sx started 04/03/26, after colleague unwell. No SOB. No prior similar episodes per pt. Not seen elsewhere for this.

O/E: T 38.4, throat injected, tonsils enlarged with exudates. Chest clear.

Dx: Acute tonsillitis (J03.9).

Plan: Amoxicillin 500 mg TDS x 7 days, paracetamol PRN. MC 2 days. Review if not better in 3/7.

10/03/26 — Review: afebrile, improving. Complete abx course. Discharge from follow-up if resolved.`;

const NOT_MENTIONED = "Not mentioned in your notes, so this is ticked No. Check it.";
const SWAP = "Day and month could be the wrong way round.";
const PLAN = "Plan: Amoxicillin 500 mg TDS x 7 days, paracetamol PRN. MC 2 days.";
const either = (a: string, b: string, la: string, lb: string) => [
  { label: la, value: a },
  { label: lb, value: b },
];

const answer = (b: Omit<ReviewBox, "kind">): ReviewBox => ({ kind: "answer", ...b });
const other = (id: string, page: number, rect: ReviewBox["rect"], label: string, who: string): ReviewBox => ({
  id, page, rect, label, who, kind: "other", answerY: rect[3] - 26,
});
const sign = (id: string, page: number, rect: ReviewBox["rect"], who: string): ReviewBox => ({
  id, page, rect, label: who, who, kind: "sign",
});

export const SAMPLE_BOXES: ReviewBox[] = [
  // ---- Page 1, Section 1 Part A. Demographics: what the doctor typed, never the model.
  answer({ id: "co1", page: 0, rect: [88, 188, 818, 236], label: "Company name", value: "Northwind Logistics Pte Ltd", confident: true, source: "Northwind Logistics Pte Ltd" }),
  answer({ id: "pol1", page: 0, rect: [818, 188, 980, 236], label: "Policy no.", value: "GHS-204418", confident: true, source: "GHS-204418" }),
  answer({ id: "emp", page: 0, rect: [88, 238, 648, 290], label: "Name of employee", value: "Lim Wei Ling", confident: true, source: "Lim Wei Ling" }),
  answer({ id: "nric1", page: 0, rect: [648, 238, 818, 290], label: "NRIC", value: "S8812345D", confident: true, source: "S8812345D" }),
  answer({ id: "dob1", page: 0, rect: [818, 238, 980, 290], label: "Date of birth", value: "14/02/88", confident: true, source: "14/02/1988" }),
  other("occ", 0, [88, 290, 282, 350], "Occupation", "Patient"),
  other("doe", 0, [282, 290, 462, 350], "Date of employment", "Patient"),
  other("eid", 0, [462, 290, 648, 350], "Employee ID", "Patient"),
  other("plan", 0, [648, 290, 818, 350], "Plan type", "Patient"),
  answer({ id: "sex1", page: 0, rect: [818, 290, 980, 350], label: "Gender: female", confident: true, source: "Sex: F", ticks: [[886, 317]] }),
  answer({ id: "tel", page: 0, rect: [88, 352, 462, 400], label: "Contact no.", value: "9123 4567", confident: true, source: "9123 4567" }),
  other("email", 0, [462, 352, 980, 400], "Email address", "Patient"),
  answer({ id: "dname", page: 0, rect: [88, 400, 648, 450], label: "2) Name of patient (if dependant)", note: "Only if the patient is a dependant. Leave blank if the patient is the employee." }),
  answer({ id: "dnric", page: 0, rect: [648, 400, 818, 450], label: "Dependant NRIC" }),
  answer({ id: "ddob", page: 0, rect: [818, 400, 980, 450], label: "Dependant date of birth" }),
  other("docc", 0, [88, 450, 462, 498], "Dependant occupation", "Only for a dependant"),
  other("drel", 0, [462, 450, 818, 498], "Relationship to employee", "Only for a dependant"),
  other("dsex", 0, [818, 450, 980, 498], "Dependant gender", "Only for a dependant"),
  // ---- Page 1, Part B
  answer({ id: "dx1", page: 0, rect: [88, 518, 460, 566], label: "Final diagnosis", value: "Acute tonsillitis", confident: true, source: "Dx: Acute tonsillitis" }),
  answer({ id: "sym1", page: 0, rect: [460, 518, 716, 566], label: "Symptoms experienced", value: "Fever, sore throat, cough", confident: true, source: "fever, sore throat and productive cough" }),
  answer({ id: "onset1", page: 0, rect: [716, 518, 980, 566], label: "Date symptoms first started", value: "04/03/26", source: "Sx started 04/03/26", note: `${SWAP} Which did you mean?`, choices: either("04/03/26", "03/04/26", "4 Mar 2026", "3 Apr 2026") }),
  answer({ id: "dft", page: 0, rect: [88, 568, 266, 612], label: "Date first treated", value: "07/03/26", source: "07/03/26", answerY: 594, note: SWAP, choices: either("07/03/26", "03/07/26", "7 Mar 2026", "3 Jul 2026") }),
  answer({ id: "doa", page: 0, rect: [266, 568, 460, 612], label: "Date of admission", value: "NA", note: "Outpatient visit, so admission and discharge say NA." }),
  answer({ id: "dod", page: 0, rect: [460, 568, 716, 612], label: "Date of discharge", value: "NA" }),
  answer({ id: "tx1", page: 0, rect: [716, 568, 980, 612], label: "Nature of treatment", value: "Oral antibiotics + painkillers", source: PLAN, note: "Summarised from your plan, not copied. Check the wording." }),
  answer({ id: "acc", page: 0, rect: [88, 614, 460, 652], label: "2) Accident date & time", value: "NA — illness, not an accident", answerY: 632, note: "Nothing in the notes suggests an accident, so this says NA." }),
  other("accd", 0, [460, 614, 980, 652], "How the accident happened", "Only if an accident"),
  answer({ id: "oth", page: 0, rect: [88, 654, 460, 692], label: "3) Claiming from other insurers: no", ticks: [[437, 661]], note: NOT_MENTIONED }),
  other("othn", 0, [460, 654, 716, 692], "Other insurer", "Only if claiming elsewhere"),
  other("othp", 0, [716, 654, 980, 692], "Other insurer's policy no.", "Only if claiming elsewhere"),
  other("bank", 0, [88, 712, 980, 750], "Bank details", "Patient · bank details"),
  other("chq", 0, [88, 750, 980, 788], "Cheque details", "Patient · cheque details"),
  sign("psign", 0, [100, 1150, 960, 1208], "Patient signs and dates"),
  sign("esign", 0, [88, 1232, 980, 1325], "Employer signs and stamps"),
  // ---- Page 2, Section 2: medical report
  answer({ id: "co2", page: 1, rect: [104, 298, 788, 346], label: "Company name", value: "Northwind Logistics Pte Ltd", confident: true, source: "Northwind Logistics Pte Ltd" }),
  answer({ id: "pol2", page: 1, rect: [788, 298, 985, 346], label: "Policy no.", value: "GHS-204418", confident: true, source: "GHS-204418" }),
  answer({ id: "name2", page: 1, rect: [104, 348, 788, 398], label: "1) Name of patient", value: "Lim Wei Ling", confident: true, source: "Lim Wei Ling" }),
  answer({ id: "nric2", page: 1, rect: [788, 348, 985, 398], label: "NRIC", value: "S8812345D", confident: true, source: "S8812345D" }),
  answer({ id: "dx2", page: 1, rect: [104, 400, 525, 464], label: "2) Final diagnosis", value: "Acute tonsillitis", confident: true, source: "Dx: Acute tonsillitis", answerY: 430 }),
  answer({ id: "icd", page: 1, rect: [530, 424, 674, 464], label: "ICD code", value: "J03.9", confident: true, source: "(J03.9)", chars: [["J", 550, 444], ["0", 584, 444], ["3", 618, 444], ["9", 652, 444]] }),
  answer({ id: "cause", page: 1, rect: [104, 466, 525, 530], label: "3) Cause of illness", value: "Throat infection, after contact with an unwell colleague", source: "after colleague unwell", answerY: 488, wrap: true, note: "Worked out from “after colleague unwell”. The notes don’t name a cause outright." }),
  answer({ id: "disc", page: 1, rect: [525, 466, 985, 530], label: "4) Date of discovery", value: "04/03/26", source: "Sx started 04/03/26", answerY: 504, note: "Same date as on page 1. Day and month could be swapped.", choices: either("04/03/26", "03/04/26", "4 Mar 2026", "3 Apr 2026") }),
  answer({ id: "long", page: 1, rect: [104, 530, 525, 614], label: "5) How long before consulting", value: "3 days", source: "x 3/7", answerY: 572, note: "Read “x 3/7” as 3 days." }),
  answer({ id: "sym6", page: 1, rect: [525, 530, 985, 614], label: "6) Symptoms before consulting: yes", value: "Fever, sore throat, productive cough", confident: true, source: "fever, sore throat and productive cough", answerY: 584, ticks: [[563, 557]] }),
  answer({ id: "first", page: 1, rect: [104, 616, 525, 664], label: "7) First consulted you", value: "07/03/26", source: "07/03/26", answerY: 638, note: SWAP, choices: either("07/03/26", "03/07/26", "7 Mar 2026", "3 Jul 2026") }),
  answer({ id: "tx8", page: 1, rect: [525, 616, 985, 664], label: "8) Nature & date of treatment", value: "07/03/26 — amoxicillin 500 mg TDS ×7d, paracetamol PRN", source: PLAN, answerY: 638, note: "Two things in one box: a date and the treatment. Check both." }),
  answer({ id: "same", page: 1, rect: [104, 666, 985, 730], label: "9) Same condition before: no", confident: true, source: "No prior similar episodes per pt.", ticks: [[609, 675]] }),
  answer({ id: "prior", page: 1, rect: [104, 732, 985, 830], label: "10) Prior treatment: no", confident: true, source: "Not seen elsewhere for this.", ticks: [[561, 745]] }),
  answer({ id: "adm", page: 1, rect: [104, 832, 525, 880], label: "11) Admission period", value: "NA", note: "Outpatient only, so 11 to 14 say NA." }),
  answer({ id: "hosp", page: 1, rect: [525, 832, 985, 880], label: "12) Name of hospital", value: "NA" }),
  answer({ id: "proc", page: 1, rect: [104, 882, 525, 946], label: "13) Date of surgery", value: "NA", answerY: 916 }),
  answer({ id: "lesion", page: 1, rect: [525, 882, 985, 946], label: "14) Lesion size", value: "NA", answerY: 922 }),
  answer({ id: "desc", page: 1, rect: [104, 948, 525, 1050], label: "15) Treatment given", value: "Amoxicillin 500 mg TDS for 7 days; paracetamol as needed; 2 days medical leave.", confident: true, source: PLAN, answerY: 994, wrap: true }),
  other("opc", 1, [525, 948, 985, 1050], "Operation code", "Only if surgery was done"),
  answer({ id: "inc", page: 1, rect: [104, 1052, 525, 1108], label: "16) Same incision: no", ticks: [[354, 1080]], note: "No surgery in your notes, so 16 and 17 are ticked No." }),
  answer({ id: "cos", page: 1, rect: [525, 1052, 985, 1108], label: "17) Cosmetic surgery: no", ticks: [[628, 1080]] }),
  answer({ id: "rel18", page: 1, rect: [104, 1110, 985, 1248], label: "18) Related conditions a–e: all no", ticks: [[940, 1139], [940, 1162], [940, 1186], [940, 1210], [940, 1234]], note: "None of the five is mentioned, so all are ticked No. Check each." }),
  answer({ id: "care", page: 1, rect: [104, 1250, 985, 1322], label: "19) Still under your care: no", value: "Resolved. Discharged from follow-up 10/03/26.", source: "10/03/26 — Review: afebrile, improving. Complete abx course. Discharge from follow-up if resolved.", answerY: 1290, ticks: [[527, 1265]], note: "Your note says discharge “if resolved”. Confirm it did resolve." }),
  sign("dsign", 1, [135, 1332, 488, 1382], "You sign here"),
  sign("ddate", 1, [595, 1332, 962, 1382], "You date it"),
];
