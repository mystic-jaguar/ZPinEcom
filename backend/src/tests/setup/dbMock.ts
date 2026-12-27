/**
 * The auth middleware looks up the session (suspended? logged out?) on every
 * signed-in request. Answered here, so a test queues only its route's own queries.
 * A test about the session itself sets `session.row`, and clears it afterwards.
 */
export const session: { row?: { is_active: boolean; revoked_at: Date | null } } = {};

export const withSession = (mockQuery: jest.Mock) => (sql: any, ...rest: any[]) =>
  /LEFT JOIN customer_token_revocations/.test(String(sql))
    ? Promise.resolve({ rows: session.row ? [session.row] : [] })
    : mockQuery(sql, ...rest);
