// What the API sends back for intake forms, consultation requests and
// Garo's comments. Clients and Garo get the same shapes for these.

export function publicIntake(doc) {
  return {
    id: doc._id.toString(),
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt || null,
    statusChangedAt: doc.statusChangedAt || null,
    deadline: doc.deadline || null,
    answers: doc.answers,
  };
}

export function publicConsultation(doc) {
  return { id: doc._id.toString(), createdAt: doc.createdAt, answers: doc.answers };
}

// Garo's comments belong to the client, not to one form, so they survive the
// client sending a new form.
export function publicComment(doc) {
  return { id: doc._id.toString(), body: doc.body, createdAt: doc.createdAt };
}
