# escapebook-skins

Cloudflare Worker that stores player Minecraft skins **directly in D1** as BLOBs.
No R2, no external object storage, no credit card.

- Public: `GET /api/skins/:nickname.png`, `GET /api/skins/:nickname.json`,
  `GET /api/skins/:nickname/info`, `GET /api/skins/:nickname/face.png`
- Authenticated: `POST /api/skins/upload`, `DELETE /api/skins`
- CORS: `*` for public GETs; upload/delete echo the caller's origin, restricted
  to `https://escapebook.site` and `https://www.escapebook.site`
- Limits: PNG only, max 1 MB, 64x64 or 64x32

## One-time D1 setup

Run this in the Cloudflare Dashboard → **D1** → `escapebook-db` → **Console**
(or with `wrangler d1 execute escapebook-db --remote --file=migrations/0001_create_skins.sql`):

```sql
CREATE TABLE IF NOT EXISTS skins (
  nickname TEXT PRIMARY KEY,
  skin_data BLOB NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'image/png',
  size_bytes INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

`uploaded_at` / `updated_at` are Unix timestamps in **seconds**.

## Authentication

`POST /api/skins/upload` and `DELETE /api/skins` require
`Authorization: Bearer <session_token>`.

The worker validates the token by calling:

```
GET /auth/validate
Authorization: Bearer <session_token>
X-HWID: <device id>          (empty when the caller has no device id)
```

Expected `200` body:

```json
{ "valid": true, "nickname": "Steve" }
```

`{ "ok": true, "nickname": "Steve" }` is accepted too. Any `401`/`403` from the
auth worker rejects the request.

Device-bound uploads (the launcher) may send `X-HWID`; the worker forwards it
verbatim so the auth worker can reject a token used on another device
(`401 hwid_mismatch`). Web uploads without `X-HWID` are validated by token
alone.

`/auth/validate` is implemented by `infra/auth-worker`. In production the call
goes through the `AUTH` **service binding** declared in `wrangler.toml`
(`service = "escapebook-auth"`). Calling the auth worker over its public
`*.workers.dev` hostname does not work: both Workers share the same
`*.workers.dev` zone, and Cloudflare answers that same-zone subrequest with a
404 before it reaches the auth worker.

`AUTH_WORKER_URL` is only a fallback for local development (for example when
`wrangler dev` has no local auth worker to bind to). When neither is available,
uploads/deletes fail closed with `503 auth_unavailable` (`AUTH_WORKER_URL
missing`).

## API

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/api/skins/:nickname.png` | no | Skin PNG, or the default Steve skin |
| `GET` | `/api/skins/:nickname.json` | no | CustomSkinLoader profile (see below) |
| `GET` | `/api/skins/textures/:file` | no | CSL texture alias: same PNG bytes as `:nickname.png` |
| `GET` | `/api/skins/:nickname/info` | no | `{ nickname, exists, size_bytes, uploaded_at, updated_at }` |
| `GET` | `/api/skins/:nickname/face.png` | no | 64x64 head preview (`image/png`), default Steve face when absent |
| `POST` | `/api/skins/upload` | yes | `multipart/form-data`, field `file` |
| `DELETE` | `/api/skins` | yes | Deletes the caller's skin (`?nickname=` fallback) |

Upload success:

```json
{ "ok": true, "nickname": "Steve", "url": "/api/skins/Steve.png" }
```

Errors are JSON: `{ "ok": false, "error": "code", "message": "..." }`.

Status codes: `400` invalid PNG/dimensions/nickname, `401` missing/invalid
token, `413` file over 1 MB, `503` auth unavailable (missing config or the auth
worker is down).

### CORS and preflight

A multipart upload with an `Authorization` header is not a simple request, so
the browser sends `OPTIONS /api/skins/upload` first.

- `OPTIONS` always answers **204** with `Access-Control-Allow-Methods:
  GET, POST, DELETE, OPTIONS`, `Access-Control-Allow-Headers: Authorization,
  Content-Type, X-HWID` and `Access-Control-Max-Age: 86400`.
- `Access-Control-Allow-Origin` echoes the request's `Origin` when it is
  `https://escapebook.site`, `https://www.escapebook.site` (or a localhost dev
  server). A response may hold only one value, so the worker never lists both.
- All other responses (including errors) carry the same headers; an unknown
  origin receives no `Access-Control-Allow-Origin` and the browser blocks it.
- In DevTools → Network a successful browser upload shows two requests:
  `OPTIONS` → `204`, then `POST` → `200`.

## Face previews

`GET /api/skins/<nickname>/face.png` returns a 64x64 PNG of just the head, for
avatars in leaderboards, comments and profile cards. The browser does not need
to download the full skin and crop it.

- The face is the 8x8 patch at `(8, 8)` of the texture (the same coordinates in
  both 64x64 and legacy 64x32 skins), enlarged 8x with **nearest-neighbour**
  sampling. No interpolation, so it stays pixel-crisp.
- Output is a 64x64 RGBA PNG, normally ~250-350 bytes.
- Unknown nicknames, missing rows, D1 errors and PNG variants the built-in
  decoder cannot read (16-bit, interlaced, ...) fall back to the default Steve
  face cropped from the bundled default skin. The endpoint never fails an
  `<img>` with a 5xx.
- Supported stored skins: 8-bit PNG, colour types 0/2/3/4/6, filters 0-4,
  non-interlaced. The upload endpoint already restricts skins to 64x64/64x32.
- Headers: `Content-Type: image/png`, `Cache-Control: public, max-age=3600`,
  `Access-Control-Allow-Origin: *`.
- A nickname that is not nickname-shaped (letters, digits, underscore) or is
  longer than 64 characters also gets the default face: avatars are cosmetic,
  so a broken `<img>` is worse than a Steve head. No D1 lookup is performed in
  that case.
- Cache note: avatars are cached for an hour, so a freshly uploaded skin can
  keep showing the old face until the cached copy expires.

In the site, use `https://<worker-host>/api/skins/<nickname>/face.png` directly.

## Local development

```bash
npm install
npx wrangler d1 execute escapebook-db --local --file=migrations/0001_create_skins.sql
npx wrangler dev
npm run typecheck
```

## CustomSkinLoader

CustomSkinLoader 15.1 uses the `CustomSkinAPI` loader. Point the mod's source
at the worker, and keep the trailing slash on `root`:

```json
{
  "name": "EscapeBook",
  "type": "CustomSkinAPI",
  "root": "https://<worker-host>/api/skins/",
  "cacheExpire": 0,
  "enableCaching": false
}
```

For a player it requests `GET /api/skins/Steve.json` and expects a flat
`CustomSkinAPI` profile whose `skin` field is a direct URL string:

```json
{
  "skin": "https://<worker-host>/api/skins/Steve.png",
  "cape": null
}
```

The field must be a string, not an object: CustomSkinLoader parses it with
Gson, and a nested `{ "url": ..., "model": ... }` fails with
`JsonSyntaxException: Expected a string but was BEGIN_OBJECT at path $.skin`.

The worker keeps the `/api/skins/textures/Steve.png` alias for compatibility
with profile files that still point at `textures/`, and the direct
`GET /api/skins/Steve.png` URL works for browsers and launchers.

If the player has no stored skin the endpoint returns `{}` with `200`, which
CSL treats as "no custom skin" and falls back to its default behaviour.
