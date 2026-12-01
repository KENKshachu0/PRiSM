import type { D1DatabaseLike } from "@prism/adapter-d1";

/** What the log calls an account: its name on the platform it signs in with. */
export async function accountName(db: D1DatabaseLike, userId: string): Promise<string> {
  const identity = await db.prepare(
    `SELECT display_name AS displayName, username FROM auth_identities WHERE user_id=?
     ORDER BY CASE WHEN provider='munet' THEN 0 ELSE 1 END, created_at LIMIT 1`,
  ).bind(userId).first<{ displayName: string | null; username: string | null }>();
  return identity?.displayName || identity?.username || userId;
}
