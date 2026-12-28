-- Accounts and their roles, for a periodic review. Read only: it changes nothing.
-- Run it in the SQL editor. One row per account and role; check that each is expected.
WITH roles AS (
  SELECT p.id AS user_id, 'system admin' AS role, NULL::text AS organization, NULL::timestamptz AS since
  FROM public.profiles p WHERE p.is_system_admin
  UNION ALL
  SELECT p.id, format('may create organizations (limit: %s)', coalesce(p.max_owned_organizations::text, 'none')), NULL, NULL
  FROM public.profiles p WHERE p.can_create_organizations
  UNION ALL
  SELECT m.user_id, m.role || CASE WHEN m.is_active THEN '' ELSE ' (membership off)' END, o.name, m.created_at
  FROM public.org_memberships m JOIN public.organizations o ON o.id = m.org_id
  WHERE m.role IN ('owner', 'admin')
)
SELECT
  roles.role,
  roles.organization,
  u.email,
  concat_ws(' ', p.first_name, p.last_name) AS name,
  roles.since AS role_since,
  u.created_at AS account_created,
  u.last_sign_in_at AS last_sign_in
FROM roles
LEFT JOIN auth.users u ON u.id = roles.user_id
LEFT JOIN public.profiles p ON p.id = roles.user_id
ORDER BY (roles.role = 'system admin') DESC, roles.organization NULLS FIRST, roles.role, u.email;
