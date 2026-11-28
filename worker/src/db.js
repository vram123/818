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
// Worker instance to save round trips.
async function ensureIndexes(db) {
  await Promise.all([
    db.collection("users").createIndex({ email: 1 }, { unique: true }),
    db.collection("sessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("login_failures").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection("intakes").createIndex({ userId: 1, createdAt: -1 }),
    db.collection("intakes").createIndex({ createdAt: -1 }),
    db.collection("consultations").createIndex({ userId: 1, createdAt: -1 }),
    db.collection("consultations").createIndex({ createdAt: -1 }),
    db.collection("comments").createIndex({ userId: 1, createdAt: 1 }),
    db.collection("messages").createIndex({ intakeId: 1, createdAt: 1 }),
    db.collection("messages").createIndex({ consultationId: 1, createdAt: 1 }, { sparse: true }),
  ]);
}
