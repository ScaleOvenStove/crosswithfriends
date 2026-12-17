// Recognizes errors that mean "the database is unreachable right now", as
// opposed to a bad query or a bug. During a Render maintenance restart these
// arrive from every route at once for a minute or so: the server shutting
// down, refusing connections while it starts, and pool checkouts timing out.
//
// No imports on purpose: instrument.ts uses this before anything else loads.

// SQLSTATEs: admin_shutdown, crash_shutdown, cannot_connect_now,
// connection_failure, sqlclient_unable_to_establish_sqlconnection.
const UNAVAILABLE_SQLSTATES = new Set(['57P01', '57P02', '57P03', '08006', '08001']);

// Node socket errors from the pg driver when the host is down or drops us.
const UNAVAILABLE_SYSCALL_CODES = new Set(['ECONNREFUSED', 'ECONNRESET']);

// pg and pg-pool report these as plain Errors with no code.
const UNAVAILABLE_MESSAGES = [
  'Connection terminated',
  'timeout exceeded when trying to connect',
  'the database system is shutting down',
  'the database system is starting up',
];

export function isDbUnavailable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const {code, message} = err as {code?: unknown; message?: unknown};
  if (typeof code === 'string' && (UNAVAILABLE_SQLSTATES.has(code) || UNAVAILABLE_SYSCALL_CODES.has(code))) {
    return true;
  }
  if (typeof message === 'string' && UNAVAILABLE_MESSAGES.some((m) => message.includes(m))) {
    return true;
  }
  // AggregateError (e.g. ECONNREFUSED on both IPv4 and IPv6) wraps the causes.
  const {errors} = err as {errors?: unknown};
  if (Array.isArray(errors) && errors.length > 0 && errors.every(isDbUnavailable)) return true;
  return false;
}

export const DB_UNAVAILABLE_FINGERPRINT = ['db-unavailable'];
export const DB_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

// Sentry beforeSend hook: every outage error becomes one warning-level issue
// instead of one error issue per route and call site.
export function groupDbUnavailable<E extends {fingerprint?: string[]; level?: string}>(
  event: E,
  hint: {originalException?: unknown} | undefined
): E {
  if (isDbUnavailable(hint?.originalException)) {
    event.fingerprint = DB_UNAVAILABLE_FINGERPRINT;
    event.level = 'warning';
  }
  return event;
}
