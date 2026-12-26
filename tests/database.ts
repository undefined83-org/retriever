export function requireTestDatabase() {
  const value = process.env.TEST_DATABASE_URL;
  if (!value) {
    if (process.env.RETRIEVER_ALLOW_SKIP === '1' && !process.env.CI) return null;
    throw new Error('TEST_DATABASE_URL required (local-only opt-out: RETRIEVER_ALLOW_SKIP=1)');
  }
  const database = decodeURIComponent(new URL(value).pathname.slice(1));
  if (!database.endsWith('_test'))
    throw new Error('Refusing database whose name does not end in _test');
  process.env.DATABASE_URL = value;
  return value;
}
