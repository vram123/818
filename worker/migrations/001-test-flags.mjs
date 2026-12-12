// Flags test accounts (isTest: true) so lists can hide them. Nothing is
// deleted. A user counts as a test account when the email is at example.com,
// .org or .net, or the name has the word "test" or "tester" in it. The flag
// set here carries isTestAuto, so down() removes only what up() set, never
// a flag Garo set by hand.

const MATCH = { $or: [{ email: /@example\.(com|org|net)$/i }, { name: /\btest(er)?\b/i }] };

export default {
  name: "001-test-flags",
  description: "Flag test accounts (isTest) so they can be hidden",

  async plan(db) {
    const users = await db.collection("users").find({ ...MATCH, isTest: { $ne: true } }, { projection: { name: 1, email: 1 } }).toArray();
    return { wouldFlag: users.length, accounts: users.map((u) => `${u.name} <${u.email}>`) };
  },

  async up(db) {
    const res = await db.collection("users").updateMany({ ...MATCH, isTest: { $ne: true } }, { $set: { isTest: true, isTestAuto: true } });
    return { flagged: res.modifiedCount };
  },

  async down(db) {
    const res = await db.collection("users").updateMany({ isTestAuto: true }, { $unset: { isTest: "", isTestAuto: "" } });
    return { unflagged: res.modifiedCount };
  },
};
