// The activity log of every case (caseEvents): status changes, messages,
// checklist changes and so on. It feeds the case timeline, the client
// timeline and the dashboard's recent activity. Garo only; clients never see
// events. actor is "garo", "client" or "system".

export const EVENT_TYPES = [
  "created", "status_changed", "priority_changed", "deadline_changed", "title_changed", "upload_link_changed",
  "archived", "restored", "intake_edited", "message_sent", "notification_sent", "note_added", "task_added",
  "task_done", "doc_requested", "doc_sent", "doc_accepted", "doc_rejected", "doc_reminder", "checklist_applied",
];

export function logEvent(db, caseDoc, type, actor, payload = {}) {
  return db.collection("caseEvents").insertOne({
    caseId: caseDoc._id,
    userId: caseDoc.userId,
    type,
    actor,
    payload,
    isTest: Boolean(caseDoc.isTest),
    createdAt: new Date(),
  });
}

export function publicEvent(doc) {
  return {
    id: doc._id.toString(),
    caseId: doc.caseId.toString(),
    clientId: doc.userId ? doc.userId.toString() : null,
    type: doc.type,
    actor: doc.actor,
    payload: doc.payload || {},
    createdAt: doc.createdAt,
  };
}
