// Free consultation answers (pages/consultation.html). Every field is a fixed
// choice except the phone and the notes. Keep the choices in sync with
// pages/consultation.html and the labels in src/js/portal.js.

import { looksSensitive, SENSITIVE_MESSAGE } from "./intake.js";

const FILING = ["Single", "Married filing jointly", "Head of household", "Not sure"];
const WORK = ["Employee", "Business owner", "Both", "Retired or other"];
const BUSINESS = ["Sole proprietor", "LLC", "S corporation", "Partnership or C corporation", "Not sure"];
const HELP = ["Tax preparation", "Tax planning", "Bookkeeping", "Payroll", "IRS or FTB letter", "Something else"];
const PLANS = ["Buying a home", "Starting or growing a business", "Buying a vehicle or equipment for work", "Saving for retirement", "Getting married or having a child", "Selling property or investments", "None of these"];
const INCOME_MAX = 500000;
const NOTES_MAX = 2000;
const PHONE = /^[0-9()+.\-\s]{7,25}$/;

function one(value, choices, field, errors) {
  if (choices.includes(value)) return value;
  errors.push(field);
}

function some(value, choices, field, errors) {
  if (Array.isArray(value) && value.length && value.length <= choices.length && value.every((v) => choices.includes(v))) {
    return [...new Set(value)];
  }
  errors.push(field);
}

// Returns { answers } with only known fields, or { error }.
export function validateConsultation(body) {
  const b = body || {};
  const errors = [];
  const income = Number(b.income);
  const phone = typeof b.phone === "string" ? b.phone.trim() : "";

  const answers = {
    filing: one(b.filing, FILING, "filing", errors),
    work: one(b.work, WORK, "work", errors),
    income: Number.isInteger(income) && income >= 0 && income <= INCOME_MAX ? income : errors.push("income"),
    help: some(b.help, HELP, "help", errors),
    plans: some(b.plans, PLANS, "plans", errors),
    phone: !phone || PHONE.test(phone) ? phone : errors.push("phone"),
    notes: typeof b.notes === "string" && b.notes.length <= NOTES_MAX ? b.notes.trim() : (b.notes == null ? "" : errors.push("notes")),
  };
  if (answers.work === "Business owner" || answers.work === "Both") {
    answers.business = one(b.business, BUSINESS, "business", errors);
  }

  if (errors.length) return { error: "Please check these answers: " + errors.join(", ") };
  if (looksSensitive(answers.notes)) return { error: SENSITIVE_MESSAGE };
  return { answers };
}
