-- A shop's staff record follows the account's membership and name.

-- Removing a member used to leave their billing access in place, to come back with them when they were added again.
-- Nobody loses anything they can use: without a membership only a platform administrator gets into a shop, and does so
-- without this record.
UPDATE staff_users SET status = 'disabled'
WHERE status = 'active' AND EXISTS (
  SELECT 1 FROM shop_staff_accounts a JOIN users u ON u.id = a.user_id
  WHERE a.shop_id = staff_users.shop_id AND a.staff_id = staff_users.id AND u.role <> 'admin'
    AND NOT EXISTS (SELECT 1 FROM shop_members m WHERE m.shop_id = a.shop_id AND m.user_id = a.user_id)
);

-- Records made by granting billing access were named by the account id, which the operation history then showed.
UPDATE staff_users SET display_name = COALESCE((
  SELECT COALESCE(NULLIF(i.display_name, ''), NULLIF(i.username, ''))
  FROM shop_staff_accounts a JOIN auth_identities i ON i.user_id = a.user_id
  WHERE a.shop_id = staff_users.shop_id AND a.staff_id = staff_users.id
  ORDER BY CASE WHEN i.provider = 'munet' THEN 0 ELSE 1 END, i.created_at LIMIT 1
), display_name)
WHERE EXISTS (
  SELECT 1 FROM shop_staff_accounts a
  WHERE a.shop_id = staff_users.shop_id AND a.staff_id = staff_users.id AND a.user_id = staff_users.display_name
);
