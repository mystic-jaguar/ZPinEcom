import bcrypt from 'bcryptjs';

/**
 * Hold a verify-first signup in `pending_signups` (audit W-N1, ecom twin).
 * Port of website-customer/backend/utils/pendingSignup.js — both backends write
 * the SAME table, so both must follow the same rule or the hole stays open.
 *
 * The old upsert replaced password_hash on every /signup, so anyone could
 * re-register a victim's pending email with their own password; the victim then
 * typed the newest code and the account was created with the ATTACKER's
 * password. Now a LIVE pending row keeps the password its first registrant chose:
 *   - same password  -> same person retrying: refresh name/mobile and the code
 *   - other password -> refused, the row is not touched
 * An expired row is free to take over (it can no longer be verified).
 *
 * Returns true when the row now holds `otpHash` (send the email), false when
 * another sign-up is still waiting for its code (answer 409).
 *
 * ponytail: residual gap — a victim still on the code screen AFTER their row
 * expired can be handed a takeover's code. Closing it needs a nonce returned by
 * /signup and required by /verification/verifyOTP (app build + website change).
 */
export async function holdPendingSignup(
  db: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> },
  p: { id: string; email: string; name: string; mobile: string | null; userName: string; password: string; otpHash: string }
): Promise<boolean> {
  const live = await db.query(
    'SELECT password_hash FROM pending_signups WHERE email = $1 AND expires_at > NOW()',
    [p.email]
  );
  if (live.rows.length) {
    const held = live.rows[0].password_hash;
    if (!(await bcrypt.compare(String(p.password), held))) return false;
    // Re-checks password_hash + liveness in the UPDATE, so a row swapped in
    // between the two statements is never refreshed onto this person's code.
    const refreshed = await db.query(
      `UPDATE pending_signups
          SET name = $2, mobile = $3, otp_hash = $4, expires_at = NOW() + INTERVAL '10 minutes'
        WHERE email = $1 AND password_hash = $5 AND expires_at > NOW()
        RETURNING id`,
      [p.email, p.name, p.mobile, p.otpHash, held]
    );
    return refreshed.rows.length > 0;
  }
  const passwordHash = await bcrypt.hash(String(p.password), 12);
  // The WHERE on the conflict branch only lets an EXPIRED row be replaced; if a
  // concurrent signup made it live first, nothing is returned -> refuse.
  const inserted = await db.query(
    `INSERT INTO pending_signups
       (id, email, name, mobile, user_name, password_hash, otp_hash, expires_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, NOW() + INTERVAL '10 minutes', NOW())
     ON CONFLICT (email) DO UPDATE SET
       name = EXCLUDED.name, mobile = EXCLUDED.mobile, user_name = EXCLUDED.user_name,
       password_hash = EXCLUDED.password_hash, otp_hash = EXCLUDED.otp_hash,
       expires_at = EXCLUDED.expires_at, created_at = NOW()
     WHERE pending_signups.expires_at <= NOW()
     RETURNING id`,
    [p.id, p.email, p.name, p.mobile, p.userName, passwordHash, p.otpHash]
  );
  return inserted.rows.length > 0;
}
