// Intake form validation. Only general tax-situation answers are accepted:
// every field is a fixed choice except the notes, which are checked for
// Social Security and account numbers. Keep the choices in sync with
// pages/intake.html.

const FILING_STATUS = ["Single", "Married filing jointly", "Married filing separately", "Head of household", "Qualifying surviving spouse", "Not sure"];
const INCOME = ["W-2 job", "Self-employed or 1099", "Business", "Rental property", "Investments", "Retirement or Social Security", "Unemployment", "Other"];
const BUSINESS_TYPE = ["Sole proprietor", "LLC", "S corporation", "C corporation", "Partnership", "Not sure"];
const CA_RESIDENT = ["All year", "Part of the year", "No"];
const YES_NO = ["Yes", "No"];
const LETTERS = ["No", "IRS", "California FTB", "Both"];
const SERVICES = ["Tax preparation", "Business taxes", "Bookkeeping", "Payroll", "Tax planning", "IRS or FTB notices"];
const NOTES_MAX = 2000;

// SSNs and ITINs (123-45-6789), runs of 9+ digits (unformatted SSNs, bank and
// account numbers) and card numbers written in groups of four.
const SENSITIVE = [/\b\d{3}[-\s]\d{2}[-\s]\d{4}\b/, /\d{9,}/, /\b(?:\d{4}[-\s]){3}\d{4}\b/];
export const SENSITIVE_MESSAGE = "Please remove Social Security, bank or account numbers from your notes. Garo will ask for those separately.";

export function looksSensitive(text) {
  return SENSITIVE.some((re) => re.test(text));
}

function one(value, choices, field, errors) {
  if (choices.includes(value)) return value;
  errors.push(field);
}

function many(value, choices, field, errors) {
  if (Array.isArray(value) && value.length <= choices.length && value.every((v) => choices.includes(v))) {
    return [...new Set(value)];
  }
  errors.push(field);
}

// Returns { answers } with only known fields, or { error }.
export function validateIntake(body) {
  const b = body || {};
  const errors = [];
  const thisYear = new Date().getUTCFullYear();
  const taxYear = Number(b.taxYear);
  const dependents = Number(b.dependents);

  const answers = {
    taxYear: Number.isInteger(taxYear) && taxYear >= thisYear - 10 && taxYear <= thisYear ? taxYear : errors.push("taxYear"),
    filingStatus: one(b.filingStatus, FILING_STATUS, "filingStatus", errors),
    dependents: Number.isInteger(dependents) && dependents >= 0 && dependents <= 20 ? dependents : errors.push("dependents"),
    incomeSources: many(b.incomeSources, INCOME, "incomeSources", errors),
    caResident: one(b.caResident, CA_RESIDENT, "caResident", errors),
    multiState: one(b.multiState, YES_NO, "multiState", errors),
    homeowner: one(b.homeowner, YES_NO, "homeowner", errors),
    letters: one(b.letters, LETTERS, "letters", errors),
    services: many(b.services, SERVICES, "services", errors),
    notes: typeof b.notes === "string" && b.notes.length <= NOTES_MAX ? b.notes.trim() : (b.notes == null ? "" : errors.push("notes")),
  };
  if (answers.incomeSources?.includes("Business")) {
    answers.businessType = one(b.businessType, BUSINESS_TYPE, "businessType", errors);
  }

  if (errors.length) return { error: "Please check these answers: " + errors.join(", ") };
  if (looksSensitive(answers.notes)) return { error: SENSITIVE_MESSAGE };
  return { answers };
}
