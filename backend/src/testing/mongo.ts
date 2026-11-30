import mongoose from 'mongoose';

/** Connect the worker to the shared in-memory MongoDB (URI from globalSetup). */
export async function connectTestDb(): Promise<void> {
  const uri = process.env.MONGO_TEST_URI ?? process.env.MONGO_URI!;
  if (mongoose.connection.readyState === 0) {
    // Each Jest worker gets its own database, so suites running side by side never wipe each other's rows.
    await mongoose.connect(uri, { dbName: `test_w${process.env.JEST_WORKER_ID ?? '1'}` });
  }
  // Unique indexes enforce idempotency; tests must not race their background build.
  await Promise.all(mongoose.modelNames().map((n) => mongoose.model(n).init()));
}

/** Wipe every collection between tests, so each test starts from a clean slate. */
export async function clearTestDb(): Promise<void> {
  const { collections } = mongoose.connection;
  await Promise.all(Object.values(collections).map((c) => c.deleteMany({})));
}

export async function disconnectTestDb(): Promise<void> {
  await mongoose.connection.dropDatabase().catch(() => undefined);
  await mongoose.disconnect();
}
