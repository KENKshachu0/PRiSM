import type { CustomWrites } from "./types";

export const memberWrites: CustomWrites<"staff_access"> = {
  staff_access: {
    statements: ({ userId, staffId, name, to }, { shop, event, input }) => {
      const at = event.occurredAt.toISOString();
      return [
        {
          // Nobody signs in as this staff member with a password: what fills those columns is never told to anyone.
          sql: `INSERT INTO staff_users (shop_id, id, username, display_name, password_hash, password_salt, role, status, created_at, updated_at)
                VALUES (${shop}, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(shop_id, id) DO UPDATE SET display_name = excluded.display_name, role = excluded.role,
                  status = excluded.status, updated_at = excluded.updated_at`,
          params: [staffId, `account:${userId}`, name, input.id(), input.id(),
            to === "none" ? "viewer" : to, to === "none" ? "disabled" : "active", at, at],
        },
        {
          sql: `INSERT INTO shop_staff_accounts (shop_id, user_id, staff_id) VALUES (${shop}, ?, ?) ON CONFLICT(shop_id, user_id) DO NOTHING`,
          params: [userId, staffId],
        },
      ];
    },
  },
};
