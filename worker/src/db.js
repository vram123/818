// MongoDB access. Workers cannot share a connection between requests, so each
// request opens one client and closes it after the response is sent.

let indexesReady = false;

export async function withDb(env, ctx, fn) {
  if (!env.MONGODB_URI) throw new Error("Server is missing MONGODB_URI");
  // Imported here, not at the top of the file: older bson releases ran crypto
  // while loading, which Workers forbids outside a request.
  const { MongoClient, ObjectId } = await import("mongodb");
  const client = new MongoClient(env.MONGODB_URI, { maxPoolSize: 1, serverSelectionTimeoutMS: 5000 });
  try {
    const db = client.db(env.MONGODB_DB);
    if (!indexesReady) {
      await ensureIndexes(db);
      indexesReady = true;
    }
    return await fn(db, ObjectId);
  } finally {
    ctx.waitUntil(client.close());
  }
}

// createIndex is a no-op when the index exists, so this only runs once per
// Worker instance to save round trips. The migrations (scripts/migrate.mjs)
// and tests call it too, so every index is declared here once.
export const INDEXES = [
  ["users", { email: 1 }, { unique: true }],
  ["sessions", { expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ["login_failures", { expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ["intakes", { userId: 1, createdAt: -1 }],
  ["intakes", { createdAt: -1 }],
  ["consultations", { userId: 1, createdAt: -1 }],
  ["consultations", { createdAt: -1 }],
  ["comments", { userId: 1, createdAt: 1 }],
  ["messages", { intakeId: 1, createdAt: 1 }],
  ["messages", { consultationId: 1, createdAt: 1 }, { sparse: true }],
  ["messages", { caseId: 1, createdAt: 1 }],
  // One case per intake form or consultation request; manual cases have no sourceId.
  ["cases", { source: 1, sourceId: 1 }, { unique: true, name: "source_sourceId_unique", partialFilterExpression: { sourceId: { $type: "objectId" } } }],
  ["cases", { userId: 1, createdAt: -1 }],
  ["cases", { status: 1, createdAt: -1 }],
  ["caseEvents", { caseId: 1, createdAt: -1 }],
  ["caseEvents", { userId: 1, createdAt: -1 }],
  ["caseEvents", { createdAt: -1 }],
  ["notes", { userId: 1, createdAt: -1 }],
  ["notes", { caseId: 1, createdAt: -1 }],
  ["tasks", { status: 1, dueDate: 1 }],
  ["tasks", { userId: 1 }],
  ["tasks", { caseId: 1 }],
  ["documentRequests", { caseId: 1, createdAt: 1 }],
  ["documentRequests", { status: 1 }],
];

export async function ensureIndexes(db) {
  await Promise.all(INDEXES.map(([collection, keys, options]) => db.collection(collection).createIndex(keys, options || {})));
}
