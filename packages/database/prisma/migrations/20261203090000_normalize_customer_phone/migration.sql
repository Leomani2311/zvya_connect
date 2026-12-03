-- Data migration: recompute Customer."phoneNormalized" with the India-default rule
-- used by normalizePhone() in the API (strip non-digits, drop a leading "00" or a
-- trunk "0", and prefix 91 to 10-digit mobile numbers), so "+91 98765 43210",
-- "098765 43210" and "9876543210" are recognised as the same contact.
UPDATE "Customer" AS c
SET "phoneNormalized" = NULLIF(
  CASE WHEN length(s.local) = 10 AND s.local ~ '^[6-9]' THEN '91' || s.local ELSE s.local END,
  '')
FROM (
  SELECT id, CASE WHEN length(intl) = 11 AND intl LIKE '0%' THEN substr(intl, 2) ELSE intl END AS local
  FROM (
    SELECT id, CASE WHEN digits LIKE '00%' THEN substr(digits, 3) ELSE digits END AS intl
    FROM (SELECT id, regexp_replace(phone, '\D', '', 'g') AS digits FROM "Customer" WHERE phone IS NOT NULL) AS raw
  ) AS stripped
) AS s
WHERE c.id = s.id;
