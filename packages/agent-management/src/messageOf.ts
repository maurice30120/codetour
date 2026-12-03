/**
 * The one extraction of an unknown failure's message.
 *
 * Every surface displays what went wrong by reading a caught value's message,
 * whatever the shape it was thrown in: the package's own processes, the Agent
 * Controller, the two hosts and the creation CLI. Spelled once here, a change
 * of that reading — a name, a fallback, a nested cause — is made in one place
 * instead of in every copy the diff of spec #383 left behind.
 *
 * It lives in this package because the package and the core both depend on it:
 * it is the only module they already share, and it holds no host fact.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
