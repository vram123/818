// Adds three starter document checklists Garo can apply to a case in one
// click, then edit or delete in Settings. Skips any that already exist by
// name; down() removes only the ones this added (seeded: true) that Garo has
// not edited since.

const STARTERS = [
  {
    name: "Individual return: W-2 employee",
    items: [
      { label: "W-2 from each employer", description: "", required: true },
      { label: "Last year's tax return", description: "Federal and California, if we did not prepare it.", required: true },
      { label: "1099-INT and 1099-DIV", description: "Bank interest and investment dividends.", required: false },
      { label: "1098 mortgage interest statement", description: "", required: false },
      { label: "Childcare provider receipts", description: "With the provider's name and address.", required: false },
      { label: "1095-A", description: "Only if you bought health insurance through Covered California.", required: false },
    ],
  },
  {
    name: "Self-employed",
    items: [
      { label: "1099-NEC and 1099-K forms", description: "Every 1099 you received for your work.", required: true },
      { label: "Income and expense summary", description: "A profit and loss report or your own totals by category.", required: true },
      { label: "Estimated tax payments made this year", description: "Federal and California, with dates.", required: true },
      { label: "Last year's tax return", description: "", required: true },
      { label: "Vehicle mileage log", description: "Business miles and total miles for the year.", required: false },
      { label: "Home office size", description: "Square feet of the office and of the whole home.", required: false },
    ],
  },
  {
    name: "Vehicle or equipment purchase",
    items: [
      { label: "Purchase contract or bill of sale", description: "", required: true },
      { label: "Date placed in service", description: "The day you started using it for business.", required: true },
      { label: "Business use percentage", description: "A mileage log or your estimate of business use.", required: true },
      { label: "Loan or lease documents", description: "", required: false },
    ],
  },
];

export default {
  name: "003-checklist-templates",
  description: "Add three starter document checklists",

  async plan(db) {
    const have = new Set(await db.collection("checklistTemplates").distinct("name"));
    return { wouldAdd: STARTERS.filter((s) => !have.has(s.name)).map((s) => s.name) };
  },

  async up(db) {
    const have = new Set(await db.collection("checklistTemplates").distinct("name"));
    const docs = STARTERS.filter((s) => !have.has(s.name)).map((s) => ({ ...s, seeded: true, createdAt: new Date() }));
    if (docs.length) await db.collection("checklistTemplates").insertMany(docs);
    return { added: docs.length };
  },

  async down(db) {
    const res = await db.collection("checklistTemplates").deleteMany({ seeded: true, updatedAt: { $exists: false } });
    return { removed: res.deletedCount };
  },
};
