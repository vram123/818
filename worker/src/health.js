// GET /health/db checks the MongoDB connection. index.js serves it only to
// requests addressed to localhost (wrangler dev), never in production.

export async function handleDbHealth(env) {
  const json = (body, status) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (!env.MONGODB_URI) return json({ ok: false, error: "MissingMONGODB_URI" }, 500);

  const start = Date.now();
  let client;
  try {
    // Imported inside the handler: Workers forbid crypto work at module load.
    const { MongoClient } = await import("mongodb");
    client = new MongoClient(env.MONGODB_URI, { maxPoolSize: 1, serverSelectionTimeoutMS: 8000 });
    await client.db("accounting_app").command({ ping: 1 });
    return json({ ok: true, ms: Date.now() - start }, 200);
  } catch (err) {
    // Only the error type and server code name, never the message, which can echo connection details.
    const error = err?.codeName ? `${err.name}:${err.codeName}` : err?.name || "UnknownError";
    return json({ ok: false, error, ms: Date.now() - start }, 503);
  } finally {
    if (client) await client.close().catch(() => {});
  }
}
