// Creates a case for every intake form and free consultation request that
// does not have one yet, and links their messages to it.
//
// Status mapping (nothing is ever mapped to "closed"; an unclear record goes
// to the earlier status):
//   intake "new" (Sent)                     -> new
//   intake "reviewed" (Received by Garo)    -> contacted if Garo has sent the
//                                              client a message or comment, else new
//   intake "answered" (Garo answered)       -> contacted
//   intake "final" (Final solution)         -> solution_delivered
//   consultation, Garo has replied          -> contacted
//   consultation, no reply from Garo        -> new
// A case whose last message is from the client keeps "client waiting".
//
// Safe to run again: a form that already has a case is skipped (and the
// unique index on cases { source, sourceId } stops duplicates), and only
// messages without a caseId are linked. Everything it writes carries a
// marker (backfilled on cases and caseEvents, caseBackfill on messages), and
// down() removes exactly that. The forms themselves are not changed.

const KINDS = [
  { collection: "intakes", source: "intake_form", field: "intakeId" },
  { collection: "consultations", source: "free_consultation", field: "consultationId" },
];

export function statusFor(kind, doc, garoTouched) {
  if (kind.source === "free_consultation") return garoTouched ? "contacted" : "new";
  switch (doc.status) {
    case "reviewed": return garoTouched ? "contacted" : "new";
    case "answered": return "contacted";
    case "final": return "solution_delivered";
    default: return "new";
  }
}

function legacyLabel(kind, doc) {
  return kind.source === "free_consultation" ? "consultation" : `intake ${doc.status || "new"}`;
}

function title(kind, doc) {
  return kind.source === "intake_form" ? `${doc.answers?.taxYear ?? ""} tax return`.trim() : "Free consultation";
}

function latest(...dates) {
  const real = dates.filter(Boolean);
  return real.length ? new Date(Math.max(...real.map((d) => d.getTime()))) : null;
}

// One row per form: the case it would get, without writing anything.
async function rows(db) {
  const users = new Map((await db.collection("users").find({}, { projection: { isTest: 1 } }).toArray()).map((u) => [u._id.toString(), u]));
  const lastComment = new Map((await db.collection("comments").aggregate([
    { $group: { _id: "$userId", at: { $max: "$createdAt" } } },
  ]).toArray()).map((c) => [String(c._id), c.at]));
  const out = [];
  for (const kind of KINDS) {
    const docs = await db.collection(kind.collection).find({}).toArray();
    const threads = new Map((await db.collection("messages").aggregate([
      { $match: { [kind.field]: { $in: docs.map((d) => d._id) } } },
      { $sort: { createdAt: 1 } },
      { $group: {
        _id: "$" + kind.field,
        count: { $sum: 1 },
        unlinked: { $sum: { $cond: [{ $ifNull: ["$caseId", false] }, 0, 1] } },
        lastFrom: { $last: "$from" },
        lastClientAt: { $max: { $cond: [{ $eq: ["$from", "client"] }, "$createdAt", null] } },
        lastGaroAt: { $max: { $cond: [{ $eq: ["$from", "garo"] }, "$createdAt", null] } },
      } },
    ]).toArray()).map((t) => [t._id.toString(), t]));
    const existing = new Map((await db.collection("cases").find({ source: kind.source, sourceId: { $in: docs.map((d) => d._id) } }, { projection: { sourceId: 1 } }).toArray())
      .map((c) => [c.sourceId.toString(), c._id]));
    for (const doc of docs) {
      const t = threads.get(doc._id.toString()) || { count: 0, unlinked: 0 };
      const commentAt = kind.source === "intake_form" ? lastComment.get(String(doc.userId)) : null;
      const lastAdmin = latest(t.lastGaroAt, commentAt);
      out.push({
        kind,
        doc,
        caseId: existing.get(doc._id.toString()) || null,
        legacy: legacyLabel(kind, doc),
        status: statusFor(kind, doc, Boolean(lastAdmin)),
        clientWaiting: t.lastFrom === "client",
        lastClientActivityAt: latest(doc.updatedAt || doc.createdAt, t.lastClientAt),
        lastAdminActivityAt: lastAdmin,
        lastGaroAt: t.lastGaroAt || null,
        isTest: Boolean(users.get(String(doc.userId))?.isTest),
        messages: t.count,
        unlinked: t.unlinked,
      });
    }
  }
  return out;
}

function count(list, key) {
  const out = {};
  for (const r of list) out[key(r)] = (out[key(r)] || 0) + 1;
  return out;
}

export default {
  name: "002-cases-backfill",
  description: "Create a case for every intake form and consultation request, and link their messages",

  async plan(db) {
    const all = await rows(db);
    const todo = all.filter((r) => !r.caseId);
    return {
      forms: all.length,
      alreadyHaveCase: all.length - todo.length,
      casesToCreate: todo.length,
      byResultingStatus: count(todo, (r) => r.status),
      bySource: count(todo, (r) => r.kind.source),
      mapping: count(todo, (r) => `${r.legacy} -> ${r.status}`),
      clientWaiting: todo.filter((r) => r.clientWaiting).length,
      testRecords: todo.filter((r) => r.isTest).length,
      archivedForms: todo.filter((r) => r.doc.archivedAt).length,
      messagesToLink: all.reduce((n, r) => n + r.unlinked, 0),
    };
  },

  async up(db) {
    const all = await rows(db);
    let created = 0, linked = 0;
    for (const r of all) {
      let caseId = r.caseId;
      if (!caseId) {
        const doc = {
          userId: r.doc.userId,
          source: r.kind.source,
          sourceId: r.doc._id,
          title: title(r.kind, r.doc),
          status: r.status,
          priority: "normal",
          taxYear: r.doc.answers?.taxYear ?? null,
          deadline: r.doc.deadline || null,
          clientWaiting: r.clientWaiting,
          isTest: r.isTest,
          createdAt: r.doc.createdAt || new Date(),
          updatedAt: new Date(),
          lastClientActivityAt: r.lastClientActivityAt,
          legacyStage: r.legacy,
          backfilled: true,
        };
        if (r.lastAdminActivityAt) doc.lastAdminActivityAt = r.lastAdminActivityAt;
        if (r.doc.archivedAt) doc.archivedAt = r.doc.archivedAt;
        try {
          caseId = (await db.collection("cases").insertOne(doc)).insertedId;
        } catch (e) {
          if (e.code !== 11000) throw e;
          caseId = (await db.collection("cases").findOne({ source: r.kind.source, sourceId: r.doc._id }))._id;
        }
        if (caseId && !r.caseId) {
          created++;
          await db.collection("caseEvents").insertOne({
            caseId, userId: r.doc.userId, type: "created", actor: "system",
            payload: { source: r.kind.source, legacyStage: r.legacy, backfilled: true },
            isTest: r.isTest, createdAt: doc.createdAt, backfilled: true,
          });
        }
      }
      if (!r.unlinked) continue;
      // Client messages up to Garo's last reply count as read; later ones are
      // still unread, like the "client waiting" flag. Garo's count as read.
      const readUpTo = r.lastGaroAt || new Date(0);
      const res = await db.collection("messages").updateMany(
        { [r.kind.field]: r.doc._id, caseId: { $exists: false } },
        [{ $set: {
          caseId,
          caseBackfill: true,
          direction: { $cond: [{ $eq: ["$from", "client"] }, "inbound", "outbound"] },
          readAt: { $cond: [{ $or: [{ $eq: ["$from", "garo"] }, { $lte: ["$createdAt", readUpTo] }] }, "$createdAt", "$$REMOVE"] },
        } }],
      );
      linked += res.modifiedCount;
    }
    return { casesCreated: created, messagesLinked: linked };
  },

  async down(db) {
    const messages = await db.collection("messages").updateMany({ caseBackfill: true }, { $unset: { caseId: "", direction: "", readAt: "", caseBackfill: "" } });
    const events = await db.collection("caseEvents").deleteMany({ backfilled: true });
    const cases = await db.collection("cases").deleteMany({ backfilled: true });
    return { casesRemoved: cases.deletedCount, eventsRemoved: events.deletedCount, messagesUnlinked: messages.modifiedCount };
  },
};
