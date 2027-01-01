# Organisation logo

Settings → Company logo lets a user with `settings.manage` upload, replace or remove the organisation's logo.
It is shown in:
- the sidebar's organisation switcher;
- the public website enquiry form.

Without a logo, the organisation's initials are shown instead, in a colour picked from its name (`components/logo.tsx`).

## Storage

There is no file storage yet, so the image is kept in the database, in `OrganisationLogo` (one row per organisation). This table:
- is tenant-isolated like every other tenant table (RLS `tenant_isolation`, FORCE);
- holds at most 512 KB per logo, enforced by both the API and a CHECK constraint;
- is deleted with its organisation.

When file storage (S3) arrives, the rows can be copied there and this table dropped.

## What is accepted

- **Types:** PNG, JPEG or WebP, recognised from the file's bytes. The file name and any type the browser claims are ignored.
- **Refused:** SVG, because it can carry scripts; animated PNG and WebP; damaged files.
- **Limits:** at most 512 KB, and 16 to 4,096 pixels on each side.
- **Metadata removed before storing**, because the logo is public:
  - PNG: text, EXIF and time chunks;
  - JPEG: EXIF, XMP and other APP segments, and comments;
  - WebP: EXIF and XMP chunks.
- **Not re-encoded:** the image itself is not decoded or re-encoded, so no image library is needed (`modules/crm/logo.ts`).

Errors are `400` with codes `LOGO_INVALID`, `LOGO_TOO_LARGE` and `LOGO_DIMENSIONS`. Reading a missing logo returns `404 LOGO_NOT_FOUND`.

## Serving

| Route | Who | Notes |
| --- | --- | --- |
| `GET /organisations/:id/logo` | Members | Private cache. The web app fetches it with the session cookie and shows a blob URL. |
| `PUT /organisations/:id/logo` `{ image }` | `settings.manage` | Base64 or a data: URL. 20 per minute. Each upload increases `version`. |
| `DELETE /organisations/:id/logo` | `settings.manage` | 204, also when there was none. |
| `GET /public/lead-capture/:key/logo` | Anyone | Only while the enquiry form is on. `Cross-Origin-Resource-Policy: cross-origin`. |

- **Headers:** images are served with their own type, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and an ETag (304 on a match).
- **Caching:** `?v=<version>` makes the response cacheable for a year.
- **Where the version is exposed:** `logoVersion` is included in `GET /organisations/:id/workspace` and in the public form info.
- **Audit:** `organisation.logo_updated` (version, type, size, dimensions) and `organisation.logo_removed`. No image data is kept in the audit log.

## Rollback

Run `packages/database/sql/rollback/20270101163123_organisation_logo.sql`. It drops the table, so every uploaded logo is lost. Export them first if they must be kept (the query is in the file).
