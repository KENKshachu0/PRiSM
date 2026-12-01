-- Fine-grained per-member shop permissions and cleanup of demoted-owner staff leftovers.

ALTER TABLE shop_members ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '[]';

-- A former owner demoted to staff used to retain an active staff_users row with role='owner'.
-- Revoke those leftovers so demoted owners start with no permissions until explicitly granted.
UPDATE staff_users
SET role = 'viewer', status = 'disabled'
WHERE role = 'owner' AND status = 'active' AND EXISTS (
  SELECT 1
  FROM shop_staff_accounts a
  JOIN shop_members m ON m.shop_id = a.shop_id AND m.user_id = a.user_id
  WHERE a.shop_id = staff_users.shop_id
    AND a.staff_id = staff_users.id
    AND m.role = 'staff'
);

-- Migrate active legacy billing managers to the full staff permission preset.
UPDATE shop_members
SET permissions_json = '["sessions.read","sessions.operate","sessions.override","players.read","players.manage","players.balance","orders.read","orders.manage","resources.read","resources.operate","resources.manage","pricing.read","pricing.manage","assets.read","assets.manage","reports.read","reports.manage","audit.read"]'
WHERE role = 'staff' AND EXISTS (
  SELECT 1
  FROM shop_staff_accounts a
  JOIN staff_users s ON s.shop_id = a.shop_id AND s.id = a.staff_id
  WHERE a.shop_id = shop_members.shop_id
    AND a.user_id = shop_members.user_id
    AND s.status = 'active'
    AND s.role = 'manager'
);

-- Migrate active legacy billing viewers to the read-only permission preset.
UPDATE shop_members
SET permissions_json = '["sessions.read","players.read","orders.read","resources.read","pricing.read","assets.read","reports.read","audit.read"]'
WHERE role = 'staff' AND EXISTS (
  SELECT 1
  FROM shop_staff_accounts a
  JOIN staff_users s ON s.shop_id = a.shop_id AND s.id = a.staff_id
  WHERE a.shop_id = shop_members.shop_id
    AND a.user_id = shop_members.user_id
    AND s.status = 'active'
    AND s.role = 'viewer'
);
