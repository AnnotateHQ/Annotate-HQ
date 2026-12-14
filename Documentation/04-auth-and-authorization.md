# 4. Authentication & Authorization

Annotate HQ checks every request at three levels, in this order:

1. **Authentication**: who is making the request? (`get_current_user`)
2. **Resource authorization**: may this person use this organization, workspace, dataset or
   sample at all? (`authorize_*`)
3. **Domain permission**: given their role on this specific sample, may they do this specific
   action? (`services/access.py`)

Each level is defined in one place. The code is in these files:

| File | What it contains |
|------|---------------|
| [`dependencies.py`](../backend/src/dependencies.py) | `get_current_user`, `get_current_superuser`, `require_same_site`, the `authorize_*` helpers and the shared guards (table in Level 2) |
| [`services/access.py`](../backend/src/services/access.py) | a person's roles on a sample, who sees every layer, which status changes a role may make, and the request-scoped memo of these answers |
| [`services/auth_service.py`](../backend/src/services/auth_service.py) | password hashing and the tokens |
| [`routes/auth.py`](../backend/src/routes/auth.py) | sign-in, refresh, sign-out, and changing the account's own email and password |
| [`services/token_revocation.py`](../backend/src/services/token_revocation.py) | the revocation list in Redis |
| [`services/reauth.py`](../backend/src/services/reauth.py) | asking for the password again, with a cap on wrong answers |

## Level 1: Authentication (JWT)

Sign-in uses two JSON Web Tokens (JWT), created in
[`services/auth_service.py`](../backend/src/services/auth_service.py):

| Token | Lifetime | Setting | `type` claim |
|-------|----------|---------|--------------|
| Access token | 15 minutes | `ANNOTATEHQ_ACCESS_TOKEN_EXPIRE_MINUTES` | `access` |
| Refresh token | 3 days | `ANNOTATEHQ_REFRESH_TOKEN_EXPIRE_DAYS` | `refresh` |

A claim is one named field inside the token. Both tokens have the same claims:

| Claim | Meaning |
|-------|---------|
| `sub` | the user id |
| `iat`, `exp` | when the token was issued, and when it expires |
| `type` | `access` or `refresh` |
| `iss` | the issuer, always `annotatehq` (`TOKEN_ISSUER`). A token without it, or with another value, is refused. |
| `jti` | a unique id for this token, used by the revocation list |
| `pwc` | the account's password-change stamp when the token was made (see below) |
| `sid` | the sign-in session. It is created at sign-in and copied into every token of that session at each refresh. The password re-check counts wrong answers per session. |

Both tokens are signed with `ANNOTATEHQ_JWT_SECRET_KEY`. The algorithm is HS256 by default.
`ANNOTATEHQ_JWT_ALGORITHM` accepts HS256, HS384 or HS512.

`decode_token(token, expected_type=...)` returns nothing when:

- the signature, expiry or issuer is wrong;
- one of `exp`, `iat`, `sub`, `jti`, `iss` and `type` is missing;
- the token cannot be parsed;
- the `type` claim does not match. This stops a refresh token from being used as an access token.

### Where each token lives in the browser

The two tokens are stored and sent differently
([`routes/auth.py`](../backend/src/routes/auth.py)).

The **access token** comes back in the body of the login and refresh responses. The frontend
keeps it in memory ([`stores/authStore.ts`](../frontend/src/stores/authStore.ts)) and sends it
as `Authorization: Bearer …` on every API call. It is gone when the page closes.

The **refresh token** is never in a response body. Login sets it as a cookie with these
attributes:

| Attribute | Effect |
|-----------|--------|
| `HttpOnly` | No script on the page can read it. |
| `SameSite=Strict` | The browser never attaches it to a request that another site started. |
| `Secure` (production) | The browser sends it over HTTPS only. |
| `__Host-` name prefix (production) | The browser accepts the cookie only from this exact host, over HTTPS, with `Path=/` and no `Domain`. No other host can set or overwrite it, a sibling subdomain included. |

| Mode | Cookie name | Path |
|------|-------------|------|
| Production | `__Host-annotatehq_refresh` | `/` |
| Dev mode | `annotatehq_refresh` | `/api/auth` |

The `__Host-` prefix requires `Path=/`, so in production the cookie is sent with every request
to the site. The API reads it only on refresh and sign-out. Sign-in only sets it. Dev mode runs
over plain http, where the prefix cannot be used, so it uses the plain name and the narrower path.
`ANNOTATEHQ_DEBUG` decides the mode: `true` is dev mode, `false` is production (see
[15](15-settings-reference.md)).

A browser drops a `Secure` cookie that arrives over plain http. A production deploy without TLS
therefore signs everyone out at their first refresh.

In production a cookie with the plain name is never read. Every reply that sets or clears the
refresh cookie also deletes a cookie of the plain name (`_clear_plain_named_cookie`). Such a
cookie can come from dev mode, or from an older version of the app.

Nothing that grants access is ever written to web storage. The values the frontend does keep
there are listed under [Browser storage](#browser-storage) below.

#### Protection against XSS and CSRF

A script injected into the page (XSS) can read localStorage. The refresh token is valid for three
days and renewed on every use, and in an HttpOnly cookie a script cannot copy it.

The access token is sent in a header. It lives only fifteen minutes, and another site cannot make
a browser send a credential that is not a cookie, so the data routes are not exposed to
cross-site request forgery (CSRF). Only the routes that read or set the cookie (`login`,
`refresh`, `logout`) need a CSRF defence. It has two parts:

1. `SameSite=Strict` on the cookie.
2. `require_same_site` ([`dependencies.py`](../backend/src/dependencies.py)). It refuses the
   request (`403`) when its `Sec-Fetch-Site` header says `cross-site`, or when its `Origin` host
   is neither the request's own host nor the host of one of the configured origins
   (`ANNOTATEHQ_CORS_ORIGINS`). The configured origins are accepted for a proxy that rewrites the
   Host header. A request with no `Origin` header does not come from a browser, has no cookie
   attached, and passes.

Each configured origin can therefore call the API with the person's credentials (CORS) and pass
this check. List only addresses you control.

Login reads no cookie but is guarded too, because it sets one. Otherwise another site could sign
a browser into an account of its choosing.

A script running on the page can still call `refresh`. The browser attaches the cookie, and the
script has API access while the page stays open. The cookie only stops a script from copying out
a credential that lasts for days. The defence against the script itself is the Content Security
Policy (`script-src 'self'`, no third-party scripts).

#### The check on every request

`get_current_user` ([`dependencies.py`](../backend/src/dependencies.py)) runs on every protected
route and enforces:

```mermaid
flowchart TD
    A[Bearer token] --> B{decode_token type=access?}
    B -- no/expired --> R1[401]
    B -- ok --> C{user exists & active?}
    C -- no --> R2[401]
    C -- yes --> D{token pwc = account's current stamp?}
    D -- no --> R3[401 sign-in details changed]
    D -- yes --> OK[request proceeds as current_user]
```

After these checks it:

- records the session id for the password re-check (`reauth.current_session_id`). A token with
  no `sid` uses its `jti` instead;
- records the account for the request's log lines;
- commits the read, so the request does not keep a pooled database connection while it waits on
  anything else.

#### How a password change ends every session

The `pwc` check makes a password or email change invalidate every token issued before it,
without storing sessions on the server:

1. A password or email change sets `password_changed_at` on the account.
2. Every token contains the value of that field at the moment the token was made, as the `pwc`
   claim. It is written as a whole number of microseconds (`password_stamp` in
   [`services/auth_service.py`](../backend/src/services/auth_service.py)).
3. A token is valid only while its `pwc` equals the account's current stamp.

The check is `issued_before_password_change`, used for both kinds of token. It compares an
exact stamp rather than issue times, because a JWT records its issue time only to the whole
second. A token made earlier in the same second as a password reset would otherwise survive the
reset. A token without a `pwc` claim is compared by its issue time.

### Refresh & revocation

`POST /api/auth/refresh` takes no body. The browser sends the refresh cookie by itself. The route
([`routes/auth.py`](../backend/src/routes/auth.py),
[`services/token_revocation.py`](../backend/src/services/token_revocation.py)):

1. verifies the cookie;
2. checks in Redis that the token is not revoked;
3. checks that the user exists and is active, and that the token's `pwc` is still current;
4. revokes the presented token's `jti`, so a stolen copy cannot be used again;
5. returns a **new** access token in the body and sets a **new** refresh cookie.

A rotated token that is presented again is treated as a copy, and the **whole session** ends.
Its `sid` is revoked in Redis for as long as a refresh token lives. Whoever refreshed first, the
person or someone who copied the cookie, has the newer token, and that token stops working too.
Revoking only the presented token would let a thief who refreshed first keep rotating forever.

#### Lost refresh replies

There is one exception, for a refresh reply that never arrived: the person reloaded, closed the
tab or put the laptop to sleep while the page was renewing its session. The server has already
rotated the token, but the browser still has the old cookie, and the next page presents it,
possibly hours later.

In that case the server returns the successor token it already issued, so the session does not
split in two. It does this only when all of these are true:

- the successor has never been used;
- the session has not been revoked;
- the old token would still be valid (the successor is kept for as long as the old token would
  have lived);
- the old token was not itself handed back in this way.

Once the successor has been used, the old token is a replay and ends the session, as above.

Identity providers usually allow a grace period of 10 to 60 seconds. That would sign out everyone
whose next renewal comes later, for example after a closed tab or a laptop that slept.

A token handed back once is never handed back again. Otherwise two people sharing a copied cookie
and renewing in turn would never be detected. With this rule, the second round ends the session.
A person whose reply is lost on two renewals in a row has to sign in again.

Two tabs refreshing at the same moment also get the same successor. The rotation records the
successor with a Redis "set if absent", and only the request that sets it rotates. The other
request returns the token the first one issued.

#### When a session ends with the page open

A session can end while a page is open: signed out in another tab, the password changed
elsewhere, or a refresh refused. The page then stays loaded behind a "Your session has ended"
panel that asks the same person for their password (`AuthGuard`, `authStore.lostUser`). Unsaved
editor work is kept. Signing in as someone else discards the page, after a warning.

#### Two refresh cookies

A request with two refresh cookies is refused as if it had none (`_refresh_payload`). The app
only ever sets one. A second one could be planted by a sibling subdomain. Of two cookies with the
same name, the server reads the last, which is the planted one. The next refresh would then sign
the person into the attacker's account. In production the `__Host-` name keeps such a cookie out.
The check remains for dev mode and as a second layer of defence.

#### Sign-out

`POST /api/auth/logout` revokes the cookie's `jti` and its whole session, so a copy that was
rotated elsewhere stops working too. The reply always includes a header that clears the cookie.
A script cannot delete an HttpOnly cookie, so this reply is the only way for the browser to drop
it. The route is idempotent: a request with no cookie, an expired one or an invalid one also gets
`204`.

#### When Redis is unavailable

- **Sign-out.** The reply still clears the cookie, but answers `503`, and the sign-out is not
  recorded. Nothing retries it. The reply tells the person to sign in and out again shortly.
- **Refresh in production.** Revocation fails closed: every refresh is refused while Redis is
  unreachable, so a token that could not be revoked cannot be used during the outage. The
  refusal is a `503` "Sign-in service briefly unavailable, please retry", not a `401`, and
  nothing is issued (`_revocation_store_down`). Once Redis is back, a copy of a cookie taken
  before a failed sign-out works again until it expires (three days).
- **Refresh in dev mode.** Revocation fails open: the token is accepted without the check, so a
  developer without Redis is not locked out.

The frontend treats a `503` as a temporary failure. It keeps the session and tries again on a
later request. Only a refusal (`401` or `403`) ends the session
([`api/refreshAuth.ts`](../frontend/src/api/refreshAuth.ts)).

### Token handling in the frontend

| File | Role |
|------|------|
| [`stores/authStore.ts`](../frontend/src/stores/authStore.ts) | the session state: `status` (`booting`, `authenticated`, `anonymous`), the access token, the user, `lostUser` (the page kept behind the "Your session has ended" panel), `endSession` and `logout` |
| [`api/session.ts`](../frontend/src/api/session.ts) | `bootstrapSession` on page load, `establishSession` after a sign-in, `resumeLostSession` when another tab signs in |
| [`api/refreshAuth.ts`](../frontend/src/api/refreshAuth.ts) | `refreshAccessToken`, the one refresh for the whole app, and `currentAccessToken`, which renews a token about to expire before a request is sent |
| [`api/client.ts`](../frontend/src/api/client.ts) | the axios client: adds the token, and on a `401` renews it once and resends |
| [`api/sessionFetch.ts`](../frontend/src/api/sessionFetch.ts) | `sendWithSession`, the same for requests made with `fetch` (the AI service, a CT scan's volume) |
| [`lib/hls.ts`](../frontend/src/lib/hls.ts) | `authorizeHlsRequest`, the same for every video playlist and segment that hls.js requests |
| [`api/keepalive.ts`](../frontend/src/api/keepalive.ts) | `sendKeepalive`, a request that still completes when the page closes |
| [`lib/jwt.ts`](../frontend/src/lib/jwt.ts) | reads a token's `sub` and `exp` without verifying it. The server does the verification. |
| [`sessionEffects.ts`](../frontend/src/sessionEffects.ts) | what follows a session change: the query cache, uploads, toasts, and the other open tabs |
| [`components/layout/AuthGuard.tsx`](../frontend/src/components/layout/AuthGuard.tsx) | the loader while booting, the "Annotate HQ cannot reach its server right now." panel, the "Your session has ended" panel |

- **Page load.** The page starts with no access token, because the token was kept in memory. Its
  first step is one refresh call. It makes that call only when the session hint in local storage
  says there is a session to resume, so a first-time visitor goes straight to the login page.
  When the server cannot answer, the page tries twice more, after 1 and 2 seconds. It then shows
  the "cannot reach its server" panel with a Try again button, and keeps the hint. A `429` shows
  the panel at once and also keeps the hint. Only a refusal (`401`, `403`) removes the hint.
- **Before each request.** `currentAccessToken` renews the token first when it expires within 10
  seconds. For video pieces the margin is 30 seconds, because hls.js asks for them ahead of time.
  The requests of a tab coming back from the background then share one refresh, instead of each
  being refused.
- **On a `401`.** A request sent with the session's token is resent once with a renewed token. If
  the renewal is refused, the session ends. If the renewal gets no answer, the session stays and
  a toast is shown.
- **One refresh at a time.** Within a tab, every caller shares the refresh in progress. Across
  tabs, refreshes run one after another under a Web Locks API lock named `annotatehq-refresh`,
  because every tab shares the same single-use cookie. A refresh request times out after 15
  seconds, so it cannot keep the lock forever. After a refused refresh, further refreshes return
  "no session" for 10 seconds without asking the server. A caller that retries every second then
  does not use up the refresh rate limit (a budget of its own, separate from sign-in's).
- **Another account.** A refresh can return a token for someone other than the user the tab
  shows, for example when someone else signed in on `/login` in another tab. The tab then ends
  its session instead of continuing as that person. Signing in as someone else over a live
  session clears every cached query.
- **Other tabs.** Signing out removes the session hint. The other tabs see the storage event and
  end their sessions too. A sign-in writes `annotatehq.signedIn`. A tab that shows "Your session
  has ended" for the same user then tries the shared cookie, instead of asking for the password a
  second time.
- **Closing the page.** `sendKeepalive` sends its request (the last editor time, or releasing an
  AI session) with the current token and never refreshes. A refresh started while the page
  unloads could rotate the cookie without its reply ever arriving, and sign the person out.

### Browser storage

Every value the frontend keeps in the browser goes through
[`lib/safeStorage.ts`](../frontend/src/lib/safeStorage.ts). Each key starts with `annotatehq.`,
and no read or write throws an error. In a private window, or a browser that refuses storage,
nothing is kept and the app works without these values. Where a value had an older key name,
that name is still read. It is removed the next time the app writes the value (for the session
hint, when the hint is cleared). None of these values grants access.

| Key | Storage | What it keeps |
|-----|---------|---------------|
| `annotatehq.session` | local | `1` while there is a session to resume (older name `annotatehq-session`) |
| `annotatehq.signedIn` | local | when a tab last signed in, to tell the other tabs |
| `annotatehq.sidebar` | local | whether the sidebar is open (older name `annotatehq-sidebar`) |
| `annotatehq.assignmentsOpen.<user id>` | local | which groups are open on My Assignments (older name `annotatehq-assignments-open:<user id>`) |
| `annotatehq.trackingTold.<user id>` | local | which finished Track runs the person has been told about (older name `annotatehq-tracking-told:<user id>`) |
| `annotatehq.trainingJobs` | local | the training runs started from this browser, so a second start is refused before its frames are captured (older name `annotatehq:finetune-jobs`) |
| `annotatehq.processingStart.<dataset id>` | local | when this browser first saw the dataset's processing, for the elapsed time shown |
| `annotatehq.scanWindow.<dataset id>` | local | the window last used on a CT scan |
| `annotatehq.scanLayout` | local | the layout of the CT views |
| `annotatehq.scanPanelFolded`, `annotatehq.scanPanelWidth` | local | whether the CT side panel is folded, and its width |
| `annotatehq.browserNoticeClosed` | session | the unsupported-browser notice was closed in this tab |
| `annotatehq.chunkReloadAttempted` | session | the page has reloaded once after a code file of an older version failed to load |

### Routes without an access token

These routes run without `get_current_user` (the list is checked by
[`tests/test_authz_surface.py`](../backend/tests/test_authz_surface.py)):

- `/api/health` and `/api/health/ready`;
- `/api/auth/status`, `/api/auth/register`, `/api/auth/login`, `/api/auth/refresh` and
  `/api/auth/logout`;
- `/api/internal/token-check`, which nginx calls before a large body and refuses to anyone
  outside;
- `/api/training-exports/{export_id}/file`, which takes a signed link instead of a token. The
  link comes from the export's `/link` route, names the person, and is valid for two minutes. Its
  key is derived from `ANNOTATEHQ_JWT_SECRET_KEY`, and the person it names must still be allowed
  to download the export.

## Level 2: Resource authorization (`authorize_*`)

Four helpers in [`dependencies.py`](../backend/src/dependencies.py) control access by finding the
**organization** that owns the resource and checking that the caller is a member. They share one
private core, `_assert_org_access`:

```python
async def _assert_org_access(db, org_id, user, *, require_manage):
    if user.is_superuser:
        return                      # platform administrator: bypasses org checks
    role = await access.member_role(db, org_id, user.id)   # memoised per request
    if role is None:
        raise Refusal(403, "Not a member of this organization", error_codes.NOT_MEMBER)
    if require_manage and role not in MANAGE_ROLES:     # owner, admin, manager
        raise Refusal(
            403,
            "Insufficient permissions: manager role or higher required",
            error_codes.INSUFFICIENT_ROLE,
        )
```

The public helpers differ only in how they find `org_id` and what they return:

| Helper | Finds the organization through | Returns | 404 when |
|--------|--------------------------------|---------|----------|
| `authorize_organization` | the organization id it is given | nothing | never |
| `authorize_workspace` | workspace → org | the `Workspace` | workspace missing |
| `authorize_dataset` | dataset → workspace → org | the `Dataset` | dataset/workspace missing |
| `authorize_sample` | sample → dataset → workspace → org | the `Sample` | sample missing |

How they behave:

- **They return the loaded resource.** Routes use it instead of querying again, for example
  `ds = await authorize_dataset(db, id, user, require_manage=True)`.
- **`authorize_sample` reads everything it needs in one round.** One query reads the sample and
  the id of its organization. A second (`selectinload`) reads its assignments. It then records
  that organization in the request's memo.
- **`require_assigned=True`** on `authorize_sample` also requires a role on the sample
  (annotator, reviewer or manager). Superusers pass. A plain annotator who is not assigned to the
  sample gets `403`.
- **`with_counts=True`** on `authorize_sample` adds what a `SampleResponse` shows besides the
  sample's columns: annotation and open issue counts, and whether it was sent back for changes.
  Routes that return the sample use it.
- **`require_manage=True`** enforces manager-only actions: create or update a workspace, create,
  update or delete a dataset, assign samples, manage labels. A member with the plain `annotator`
  role gets `403`.

The other guards that routes share are in the same file:

| Guard | What it refuses |
|-------|-----------------|
| `get_current_superuser` | anyone who is not a platform administrator (`403`) |
| `require_same_site` | a cross-site call to login, refresh or logout (`403`) |
| `authorize_all_layers(db, sample_id, user, refusal)` | anyone who does not see every annotator's layer of the sample (`403` with the `refusal` message). Returns the sample. Used by the final set routes, the agreement and adjudication routes, the sample's COCO and 3D mask downloads, and starting a Track run in the final set. |
| `assert_writable(db, sample, user)` | an annotation write by someone with no role on the sample (`403`); on a sample under review, a write by someone who annotates it (`409`); on an approved sample, a write by anyone (`409`). It takes the sample's lock, then reads the status and the caller's roles again under it. |
| `assert_video_settled(db, sample)` | an annotation write, or an issue pinned to a frame (a slice on a CT scan), while the dataset is being processed with no stream yet, or while its video is being moved to another frame rate (`409`) |
| `assert_may_track(db, sample, user)` | starting or changing an AI run (Track, Detect, TotalSegmentator) by someone with no role on the sample (`403`), by its annotator once it is under review (`409`), or by anyone once it is approved (`409`) |
| `run_to_stop(db, model, run_id, user, missing=...)` | stopping someone else's AI run, unless the caller sees every layer of its sample or is a superuser (`404`, the same answer as for a run that does not exist) |
| `confirm_deletion`, `confirm_model_deletion` | a deletion without the caller's own password (`403`) |
| `upload_length(request)` | a model file upload without a stated size (`411`) or over 2 GB (`413`) |
| `release_transaction(db)` | not a refusal: it ends the read transaction before a wait on another service, so the request does not keep a database connection during the wait |

**Deleting a workspace** needs more than the manager role: the route checks for `owner` or
`admin` on top of `require_manage`, because it destroys every dataset, sample and annotation in
the workspace. This is enforced in [`routes/workspaces.py`](../backend/src/routes/workspaces.py)
and mirrored in the UI, which also asks for the workspace name to be typed out. The request must
include the caller's password (`{"password": ...}`), superusers included. Without it, the
organization's own delete password could be bypassed by deleting its workspaces one by one.

**Downloading a sample's COCO** (or, on a CT scan, its 3D mask) does not depend on the
organization role. It requires seeing every layer of that sample: being its `reviewer`, or a
manager or superuser who does not annotate it (`authorize_all_layers`, the blind rule of 3b
below). The file contains every rater's layer and the adjudication verdicts, so a blind annotator
must not get it.

### Organization roles

`MemberRole` (in [`models/organization.py`](../backend/src/models/organization.py)) has four
values. They are ranked `owner(4) > admin(3) > manager(2) > annotator(1)` (`_ROLE_RANK` in
[`services/organization_service.py`](../backend/src/services/organization_service.py)). The
"manage" set is `MANAGE_ROLES = {owner, admin, manager}`, defined next to the enum.

Assigning roles follows the ranks:

- You cannot grant a role equal to or higher than your own.
- `owner` cannot be granted by invitation (see `organization_service.add_member`). Ownership
  moves by transfer.

What each organization role may do in the organization's own routes
([`routes/organizations.py`](../backend/src/routes/organizations.py)):

| Action | Roles |
|--------|-------|
| See the members' emails | owner, admin, manager |
| Add a member, with a role below their own | owner, admin, manager |
| Rename the organization, remove a member, change a role | owner, admin |
| Delete a workspace | owner, admin |
| Transfer or delete the organization | owner |

The organization's **Settings → Roles** tab shows what each role may do, in two tables: the
organization roles, and the roles on a sample (annotator, reviewer, manager). It also explains
the blind-annotation rule below
([`RolesPanel.tsx`](../frontend/src/components/dashboard/RolesPanel.tsx)). The tab only describes
the rules and enforces none of them. When you change a permission in the routes or in
`access.py`, change the tab too.

## Level 3: Sample-level roles & domain permissions (`services/access.py`)

A user can be an **annotator** or a **reviewer** of a specific sample, never both (`422`). The
**manager** role can come on top of either. `get_sample_roles` works this out once per request, from both the legacy
single-assignee fields and the multi-rater table:

```python
roles = set()
if sample.assigned_to_id == user_id: roles.add("annotator")
if sample.reviewer_id   == user_id: roles.add("reviewer")
roles |= { row.role for row in sample_assignments where user_id == user_id }
if member_role(org of the sample, user_id) in MANAGE_ROLES: roles.add("manager")
```

Every rule below is written in terms of that role set.

### The request-scoped memo

A route often asks the same question several times: the guard, then the route, then a service.
`access.py` keeps the answers on the request's database session (`db.info["access.memo"]`):

- the organization role (`member_role`);
- the organization a dataset belongs to (`organization_of_dataset`, also filled by
  `authorize_sample` through `remember_organization`);
- the sample roles (`get_sample_roles`).

Any flush, commit or rollback on the session, and any bulk insert, update or delete, empties the
memo. An answer is therefore never used after the data it was read from changes.

For a list of samples, `samples_seen_whole` works out on which ones the caller sees every layer,
all at once instead of one sample at a time. It uses one query for the samples and their
organizations, one for the caller's assignments, and one organization-role lookup per
organization. The statistics page's bulk agreement uses it.

### 3a. Status-transition permissions

`allowed_status_transitions(roles, is_superuser)` returns the set of `(from, to)` status pairs
the caller may make. It returns `None` for "no role restriction" (managers and superusers). They
are still limited by the state machine in `sample_service.update_sample_status`. The per-role
tables are next to it:

```
ANNOTATOR_STATUS_TRANSITIONS = pending→in_progress, in_progress→completed, completed→in_progress
REVIEWER_STATUS_TRANSITIONS  = completed→review, review→approved, review→in_progress, approved→review
```

What this means for each role:

- An annotator can take a sample to `completed` but cannot approve it.
- A reviewer can approve it or send it back.
- A manager or superuser can make any change the state machine allows, except on a sample they
  are assigned to annotate and not to review. There they work blind, so they act as an annotator
  for its status. They cannot approve a final set they cannot see.
- An annotator cannot put a sample back to `pending`. On a sample several people annotate, that
  would clear everyone's Mark Complete. A manager can.

The full state machine is in
[05-data-model.md](05-data-model.md#sample-status-state-machine).

#### Completion with several annotators

When annotators are assigned, each one marks their own work complete
(`sample_assignments.completed_at`):

- An annotator's Mark Complete leaves the sample `in_progress` until the last annotator's Mark
  Complete, which takes it to `completed`.
- Nobody can complete it sooner, a manager included. An annotator who will not finish can be
  unassigned, which completes the sample if the others are done.
- An annotator can take back their "done" with "Not finished" until the review starts. This
  clears only their own. Pressing Mark Complete again succeeds.
- Every move back clears everyone's: **Request Changes**, **Re-open for Editing**
  (`completed -> in_progress`) and **Back to Pending**.
- Adding an annotator to a completed sample reopens it.
- Removing the last annotator who had not finished completes the sample. This applies whether
  they are unassigned, removed from the organization, or their account is deleted
  (`sample_service.settle_status_to_roster`, with the person who made the change in the status
  log).

A sample with nobody assigned to annotate has a single status, which any of the moves above
changes directly.

#### Fixed under review

While a sample is `review` or `approved`, its annotators and its frame range cannot change
(`409`). Send it back first. For an approved sample, re-open its review, then send it back.

An annotator added during the review could not save, so the sample could be approved without
their work. On an approved sample, a change of roster or range would leave the final set out of
date.

Reviewers, the name and (until approval) the rule can still change.

A roster change sent with `based_on` (the roster the manager's page showed) is refused with `409`
when someone changed the roster in the meantime. A page that was not reloaded therefore cannot
unassign an annotator that a colleague added after the page loaded.

#### The review lock

Handing a sample to review also stops its annotators' writes. While a sample is `review` or
`approved`, an annotation create, edit, delete or save by someone who only annotates it is
refused with `409` (`assert_writable` in [`dependencies.py`](../backend/src/dependencies.py),
called by [`routes/annotations.py`](../backend/src/routes/annotations.py) and the tracking
routes).

- **During the review**, reviewers and managers can still write, to build and adjust the final
  set.
- **Once the sample is approved**, nobody's annotations change, including the reviewer's and the
  managers' own layers. The refusal says to re-open the review (`approved -> review`) to change
  it.
- **To reopen it for its annotators**, a reviewer sends the sample back (`review ->
  in_progress`).

Without the lock, an annotator could rewrite an approved sample, and the approval would vouch for
content nobody had reviewed. The editor mirrors the rule: the annotation store becomes read-only
and a banner explains why. AI runs follow the same rule (`assert_may_track`, and
`why_it_cannot_go_on` for a run in progress).

### 3b. Blind annotation

Annotators do not see each other's annotations. Reviewers see everyone's. The decision is
`roles_can_see_all_layers(roles, is_superuser=...)`, given the role set from `get_sample_roles`:

```python
if "annotator" in roles and "reviewer" not in roles:
    return False            # acting as an annotator → blind, even if you're an owner/superuser
return is_superuser or "reviewer" in roles or "manager" in roles
```

An explicit annotator assignment takes precedence over privilege. An org owner or superuser
assigned as an annotator on a sample gets the blind view, so they can annotate without being
influenced by others' work. An unassigned manager or superuser, or any reviewer, sees all layers.

The same rule decides everything else that shows other people's work on one sample
(`access.sees_all_layers` takes a sample id):

- agreement;
- the annotator and assignment lists;
- time logs;
- the COCO download;
- measurements on a CT scan;
- verdicts;
- the final set;
- stopping someone's AI run;
- other annotators' issues and comments.

#### Who can read and change an annotation

The rule decides the annotation list, `GET /api/annotations`
([`routes/annotations.py`](../backend/src/routes/annotations.py)). The route passes
`include_all` down to `annotation_service.list_annotations_json`. When `include_all` is false,
the query returns only rows with `created_by_id == user_id`, plus legacy rows with no owner, and
never a final-set row.

Writes are stricter. An annotation is only ever edited or deleted by the person who drew it
(`_authorize_annotation` in the same file). Legacy rows with no owner are the one exception.

- For an annotator, someone else's annotation does not exist. Reading it answers `404`. Editing
  or deleting it answers `403`.
- A reviewer, manager or superuser may read it. Editing or deleting it is refused with `403` too.
  The message points to the final set, which review builds from the annotators' work instead.

Older reviews may also include adjudications: a reviewer's verdict on an annotation, or a
correction stored as the reviewer's own (see
[05](05-data-model.md#adjudication-how-a-review-is-recorded)). Rewriting the original in place
would change the record of what the annotator did, and corrupt both the audit trail and
inter-rater agreement.

#### The final set

**The final set** ([05](05-data-model.md#the-final-set-what-a-review-settles-on)) belongs to
reviewers and managers:

- Building it, taking it over and reading it (`GET /api/samples/{id}/final`,
  `POST .../final/build`, `POST .../final/claim`) answer `403` to anyone else.
- Only they may create an annotation with `is_final`. A row that is already final keeps saving
  if their role changes later, as a correction link does.
- Its rows belong to one person at a time, so the ownership rule above applies to them unchanged.
  Another reviewer takes the set over (`claim`) before editing it.
- Tracking in the final set (`is_final` on a Track run, on accepting tracked shapes, and on the
  objects) is for the set's owner only (`final_set_service.assert_owner`, `409` with the reason
  otherwise).
- Final-set runs and objects are listed only to people who see every layer.
- A run in the final set stops once the person who started it no longer owns the set, or no
  longer sees every layer (`why_it_cannot_go_on`).

#### What the sample reports

The same rule narrows what the **sample itself** reports (`sample_metrics.apply_blind_view`).
The sample's own columns are figures summed over everyone: the number of annotations of each
type, the total time spent, and the frame the last person was on. Shown to a blind annotator,
these totals would reveal the others' work.

For someone annotating a sample blind:

- every sample response shows **their own** counts, time and last frame. This covers a single
  sample, lists, "my samples", the statistics page, and the reply to a status change;
- the per-sample time log shows only their row;
- in the per-dataset time table, someone who is not a manager sees only their own rows.

Who else is assigned stays visible, since names do not influence annotations. Reviewers and
managers see the totals.

#### Organization-wide routes for managers

These routes deliberately give a manager the whole organization, workspace or dataset. They are
not filtered by `sees_all_layers`, even on samples that manager annotates:

| Route | What it gives a manager |
|-------|-------------------------|
| `GET /api/exports/{dataset_id}/download` ([`routes/exports.py`](../backend/src/routes/exports.py)) | every sample's COCO file, every layer included |
| `GET /api/exports/statistics` (same file) | the statistics ZIP: every sample's counts, time, agreement and annotator pairs |
| `GET /api/samples/statistics` ([`routes/samples.py`](../backend/src/routes/samples.py)) | the statistics page's data: every sample and everyone's time on each (the per-sample figures of a sample the manager annotates blind are their own) |
| `GET /api/samples/time-logs` (same file) | each person's time on each sample of a dataset |
| `POST /api/training-exports` and its downloads ([`routes/training_exports.py`](../backend/src/routes/training_exports.py)) | a training set made from any layer of every sample of the workspace |
| `GET /api/insights` ([`routes/insights.py`](../backend/src/routes/insights.py)) | the Insights figures over every sample of the workspace |
| `GET /api/ai/finetune/examples` without `sample_id` ([`routes/ai.py`](../backend/src/routes/ai.py)) | the training examples of every sample of the workspace, from any layer |

A manager uses these tools to run the organization's work. A manager who annotates a sample and
wants to stay unbiased does not open them while doing so. The per-sample routes (the sample's
COCO download, its agreement, its time log, its final set) keep the blind rule for managers,
because there a colleague's work would be seen by accident in the editor.

```mermaid
flowchart TD
    Q["GET /api/annotations?sample_id=…"] --> AUTHZ[authorize_sample]
    AUTHZ --> SEE{sees_all_layers?}
    SEE -- "reviewer / manager / unassigned superuser" --> ALL[return every annotator's layers]
    SEE -- "assigned annotator (even if owner)" --> MINE[return only my own + unowned]
```

## Order of the checks

```mermaid
flowchart LR
    REQ[request] --> L1[get_current_user<br/>identity]
    L1 --> L2[authorize_*<br/>org membership / manage]
    L2 --> L3[access.py<br/>sample role → action allowed?]
    L3 --> SVC[service runs]
```

A request must pass every level that applies. Organization, workspace and dataset routes stop at
Level 2. Routes on one sample (reading it, its annotations, issues and time, its status, saves)
add Level 3. Assigning people needs only `require_manage`.

### What a superuser can do

A superuser passes Levels 2 and 3 everywhere:

- They can read and change everything in every organization's workspaces, datasets and samples,
  through the API, whether or not the interface offers it.
- They can read every organization itself (`GET /api/organizations/{slug}`, members included,
  with `my_role` null when they are not a member) and its list of workspaces, so its pages open
  for them.
- They may create a workspace in any organization (`POST /api/workspaces`, through
  `authorize_organization`). The interface has no button for this when they are not a member.

The organization's own write routes still need a role in it: renaming it, its members and roles,
transferring or deleting it. A superuser changes members, transfers and deletes organizations
through the `/api/admin` routes. All of them ask for the superuser's password except removing a
member. For the rest, they add themselves as a member first.

Inside an organization, the one exception is the blind view. A superuser assigned as a sample's
annotator (and not its reviewer) sees only their own layer there, so an owner can try the
annotator's view. It does not limit the account: the same superuser can unassign themselves.

A superuser session can do anything, so actions that change who may sign in, or that delete an
organization, ask for the superuser's password again (see Re-authentication below).

## Security posture (auth + upload surface)

### Passwords

- Hashing uses bcrypt, called directly through the `bcrypt` package: `$2b$` hashes at cost 12.
  Hashes made by earlier versions through passlib still verify.
- A new password needs at least 12 characters, with an upper case letter, a lower case letter and
  a digit.
- A new password may be at most 72 bytes. bcrypt ignores everything after byte 72, so a longer
  password would accept any ending. 72 bytes is 72 plain letters, fewer with accents or emoji.
- At sign-in, a longer password is cut at 72 bytes, as bcrypt itself does. A password set before
  the length rule therefore still signs in.
- A hash costs about a quarter of a second of CPU. It runs in a worker thread, at most four at a
  time per process (`hash_password_async`, `verify_password_async`).
- `authenticate_user` verifies against a dummy hash when the email is unknown. Response time at
  login therefore cannot reveal which emails are registered.

### Tokens and sessions

Level 1 describes the tokens and the refresh cookie. In addition:

- `password_changed_at` is set by the user's own password or email change, **and** by an
  administrator's password reset, email change or deactivation. A reset therefore ends the
  sessions it is meant to end, and reactivating an account does not bring earlier sessions back.
- A deactivated account cannot sign in. A wrong password and a deactivated account get the same
  `401`.
- A refresh token with no `jti` is refused. Access tokens are not checked against the revocation
  list; they expire after fifteen minutes.
- Production startup (`assert_production_ready` in [`config.py`](../backend/src/config.py))
  refuses:
  - every signing secret published in this repository;
  - a signing secret under 32 characters;
  - a database URL with the dev or template values;
  - a Redis or job-queue URL with the dev password, or the bundled Redis or job queue named
    without a password;
  - a job queue on the same server as the main Redis.

### Early auth check and body limits

FastAPI reads a request's body before it runs the route's auth dependency. Without a separate
check, a missing token would be noticed only after the whole body had arrived, a multi-gigabyte
upload included. `EarlyAuthMiddleware` ([`middleware.py`](../backend/src/middleware.py))
therefore refuses a write before its body is read, unless it includes a validly signed, unexpired
access token. `get_current_user` still does the full check later.

The public auth routes (login, register, refresh, logout) accept writes from anyone. Their bodies
are capped at 16 KB in the same middleware. nginx applies the same 16 KB limit to every
`/api/auth/` route ([`frontend/nginx.conf`](../frontend/nginx.conf)).

Every other write has a body limit per route, in the middleware and in nginx alike. A valid token
is all FastAPI needs to read and parse a body, at several times its size in memory, before the
route checks the caller's role.

| Route | Body limit |
|-------|------------|
| media and AI routes not listed below | 1 MB |
| segmenting one frame | 64 MB |
| a fine-tune or detector training set, or a propagation clip | 256 MB (the editor's largest is about 130 MB) |
| a save of someone's annotations | 48 MB (the largest real save was under 1 MB, but a COCO import of 5,000 detailed polygons with full-precision coordinates needs about 40 MB) |
| everything else | 8 MB |

A body of unstated length is refused.

The API limits how many large bodies it parses at once, so the processes together stay inside
the container's memory ceiling:

- Bodies over 1 MB: at most two at a time per API process.
- AI routes: at most two more of their own, because they wait on the AI service and would
  otherwise keep the slots everything else needs.
- Bodies over 64 MB: one at a time per process, on top of the above.
- A request waits up to 30 seconds for its turn, then gets `503`. An AI request waits up to 120
  seconds, because starting a propagation can take a minute.

nginx treats small and large bodies differently:

- **Small bodies (8 MB and under)** are passed to the API as they arrive, not stored first. A
  write without a valid token is refused before it is read. The auth routes, whose bodies are at
  most 16 KB, are stored first.
- **Large bodies** (a save, a frame to segment, a training set or a clip) are stored by nginx
  first, after a token check:
  1. Before reading the body, nginx asks the API whether the access token is valid
     (`auth_request` to `/api/internal/token-check`). That check covers the token's signature and
     expiry only. nginx answers `404` to anyone outside who calls this path.
  2. A body without a valid token is refused with `401`, unread.
  3. A body with a valid token is collected by nginx first, even if it arrives slowly. A slow
     sender then takes up an nginx connection, not one of the API's parsing slots.
  4. nginx accepts at most 8 training sets or clips, 48 frames and 64 saves at a time, all
     callers together (`limit_conn`), since each one sits on its disk until complete. Past that
     it answers `503` at once ("The server is busy with other large requests. Try again in a
     moment."), with a `Retry-After`.
  5. Only a request whose token passed is counted, because the cap sits in a second, named
     location that the request reaches after the check. Someone who is not signed in therefore
     cannot take the slots.
- nginx drops a sender that sends nothing for 15 seconds. On the auth routes and the model upload
  the limit is 60 seconds.

Two uploads are passed on as they arrive:

- **The video upload.** The API reads it itself, after checking that the caller manages the
  dataset, and only as a multipart form (anything else is `415`).
- **A model file** (up to 2 GB). nginx checks the token first. The API checks the stated size
  (`upload_length`), then passes the file to the AI service unparsed.

The stream files the API serves (playlists, segments, sound, thumbnails) must resolve inside the
dataset's own folder. The worker writes that folder, and a link planted there could otherwise
point at any file the API can read.

### Roles and visibility

- Removing a member follows the same rank rule as changing their role: you can only remove
  someone you outrank.
- Removing a member clears their assignments in the organization, except their places as
  annotator on samples under review or approved. Those stay, giving no access, so that the review
  still counts the work it started from (see "Fixed under review").
- A sample's issue threads and its per-person time log require a role on that sample. An
  annotator sees only their own row of the time log.
- Status changes check the caller's role again against the status read under the lock.

### Exports

Every text cell of the statistics CSVs that a spreadsheet would read as a formula gets a leading
apostrophe, so it is shown as text.

### Re-authentication

Actions that cannot be undone, and actions that give out access, ask for the caller's password
again. A borrowed session is then not enough.

For any user:

- transferring or **deleting an organization**;
- **deleting a workspace, a dataset, a sample, a fine-tuned model or a detector**. Without the
  check on samples, a borrowed session could empty a dataset one sample at a time;
- **changing your own email** (the sign-in name) or password;
- **giving someone a role that manages the organization**: adding them as manager or admin, or
  promoting them to one (`grants_management` in
  [`organization_service.py`](../backend/src/services/organization_service.py)). Adding
  annotators and demoting do not ask. With only a borrowed session, an attacker could make an
  account of their own an admin, and that account would last after the session ends.

For platform administrators (`admin_password` in the request):

- deleting a user or an organization;
- transferring an organization's ownership;
- **creating an account**, since it is a new way in;
- **adding someone to an organization or changing their role there**;
- every change that decides who can use someone's account: setting a new password, changing the
  email, deactivating, granting or removing superuser, and reactivating an account (which gives
  sign-in back to whoever knows its password).

Renaming someone and removing them from an organization do not ask.

Other rules:

- On the admin routes and on member and role changes, a request refused for another reason (a
  weak password, a role above the caller's) is refused before the password is checked. Your own
  password change checks the current password first, then the new password's rules.
- A wrong current password answers `403` everywhere, including the account's own password change.
- A superuser cannot change their own email or password through the admin route
  ([`routes/admin.py`](../backend/src/routes/admin.py)), which does not ask for the current
  password. They use the account page, which does.

Wrong answers are capped (`confirm_password` in
[`services/reauth.py`](../backend/src/services/reauth.py)):

- After five wrong passwords within 15 minutes, the password checks of that sign-in session are
  refused (`429`) until the window ends. A borrowed session cannot then be used to guess the
  password through these routes.
- The count is kept in Redis per session, not per account. Counted per account, a stolen session
  could spend the tries on purpose and lock the real owner out of changing the password, which is
  the one way to end that stolen session.
- Each attempt is counted before the password is checked, so a burst of guesses gets no more than
  five. A right answer clears the count. A missing password is not counted.
- A session is identified by the `sid` claim, created at sign-in and kept through every refresh.
- With Redis down, production refuses the check (`503`) instead of running it without a cap.

### Deleting accounts that have work

The admin route refuses (`409`) to delete an account that:

- owns an organization (transfer or delete it first), or
- has any work attributed to it: annotations, review verdicts, issues raised or resolved, issue
  comments, status changes, logged time, tracked objects, or a place as annotator on a sample
  under review or approved.

See `delete_user` in [`routes/admin.py`](../backend/src/routes/admin.py), with the list from
`user_service.attributed_work` in
[`services/user_service.py`](../backend/src/services/user_service.py).

Deleting such an account would cause these problems:

- Its annotations would have no owner. Unowned annotations are shown to every annotator on the
  sample, and replaced by the next one who saves.
- Verdicts, issues and comments would lose their author.
- Logged time would be deleted.
- Tracked shapes not added yet would have no one to add them, because only an object's owner
  sees them.
- A review would lose one of the raters it counts.

A deactivated account cannot sign in, its sessions end, and its work stays attributed to it.

### Rate limiting

`RateLimitMiddleware` in `middleware.py` is on unless `ANNOTATEHQ_RATE_LIMIT_ENABLED=false`. It
uses a one-minute sliding window in Redis, with eight separate budgets:

| Budget | Per minute | Counted per | Covers |
|--------|-----------|-------------|--------|
| sign-in | 60 | client address | sign-in, registration and password change. A successful sign-in or registration is not counted, because after an upgrade a whole office signs in at once. |
| refresh | 60 | the person whose verified refresh cookie it is, else the address | token refresh. Every page load and every fifteen minutes of work refreshes, so it has its own budget. |
| uploads | 30 | person, else address | `POST` to an `/upload` route (videos, scans, model files). A folder of files uploads one after the other; a refused one waits the `Retry-After` time in the browser and is sent again. |
| heavy | 6 | person, else address | `POST` to a `/reprocess` route |
| exports | 30 | person, else address | the dataset and statistics exports, and a sample's tracked shapes. One sample's COCO (`/api/exports/sample/...`) is cheap and stays on the general budget. |
| members | 20 | person, else address | adding a member to an organization, whose answer says whether an account exists for an email |
| streams | 1,500 | person, else address | video stream pieces (`/api/media/<dataset>/hls/...`) and dataset thumbnails. A player fetches a piece every second or so, and many while seeking, and each one checks the caller against the database. |
| general | 300 | person, else address | everything else |

How the limiter works:

- "Person" means the signed-in user, when the request includes a valid access token.
- A refusal is a `429`. Its message names what was done too often and says to try again in a
  minute. The `Retry-After` header gives the same wait.
- A refused request is never counted, in any budget, so pressing a button again and again does
  not make a refusal last longer.
- nginx's own token check before a large body is not counted.
- `X-Forwarded-For` is trusted only from configured proxies (`ANNOTATEHQ_TRUSTED_PROXIES`), so a
  client cannot bypass the limiter by faking the header.
- An IPv6 client is counted per /64 network, not per address. It can usually pick any address in
  its /64, and would otherwise get a fresh budget with each one.
- If Redis is down, the limiter lets everything through, and tries Redis again after 30 seconds.

### Upload

- An extension allow-list, plus magic-byte sniffing (checking the file's first bytes).
- The filename is cut down to a basename, with `/`, `\` and unsafe characters stripped.
- A size cap checked while the file streams in (`ANNOTATEHQ_MAX_UPLOAD_GB`, 20 GB by default).
  nginx's body limit is generated from the same value by
  `frontend/docker-entrypoint.d/40-upload-limit.sh`, so the two cannot drift apart.
- An atomic compare-and-swap on `video_status`, to prevent races between concurrent uploads.
- `require_manage` authorization.

The file is written as it arrives. It is refused as soon as it turns out not to be a video or
scan, or to be too large
([`services/upload_stream.py`](../backend/src/services/upload_stream.py)). Someone who is not
signed in is stopped before that, by the early auth check above and nginx's body limit in front
of it.

### Video decoding

ffmpeg and ffprobe open an uploaded file from the local disk only (`-protocol_whitelist file`),
and only as one of the container formats an upload may have (`-format_whitelist`,
`SOURCE_INPUT_GUARD` in [`media_service.py`](../backend/src/services/media_service.py)).
Otherwise they would try any of hundreds of formats and network protocols, each one a parser that
an uploaded file could target.

They run in the video worker, which is isolated in several ways:

- **No signing key.** The worker does not get the sign-in signing key
  (`ANNOTATEHQ_VIDEO_WORKER`). It creates a random one of its own.
- **Its own database account.** On a server, the worker does not use the app's database account.
  It signs in as `annotatehq_worker`, which may only:
  - read datasets;
  - write the processing state of datasets being uploaded or processed;
  - fit the frame ranges of their samples inside a new video.

  Its column rights, and row-level policies on `datasets` and `samples`, are granted at every API
  container start, after the migrations (`python -m src.cli grant-worker` in
  `backend/entrypoint.sh`, code in [`db/worker_role.py`](../backend/src/db/worker_role.py)).
- **A check before it starts** (`python -m src.cli worker-check`). If the account lacks the rights
  it needs, the worker stops with a message instead of failing every job. In production, an
  account that can do more than that job is refused: an administrator's powers, membership of
  another account, any right on another table, view, sequence or column, or on datasets beyond its
  own columns.
- **When the account is used.** The account exists when `ANNOTATEHQ_WORKER_DB_PASSWORD` is set.
  It is used when `ANNOTATEHQ_WORKER_DATABASE_URL` names it. Production requires both, since the
  check refuses the fallback, which is the app's own account. The development stack sets neither,
  so there the worker signs in with the main database account and the check only warns.
- **Its own network.** The worker's network reaches only the database and the job queue. The
  queue is a separate Redis (`broker` in
  [`docker-compose.yml`](../infrastructure/docker/docker-compose.yml)), not the one that keeps
  the revocation list, the rate limiter and the AI sessions.
- **A limited queue account.** The worker signs in to the queue as `worker`. That account may
  queue and take jobs, and run Lua scripts (Celery's queue library needs them). It may not
  reconfigure the server, make it connect anywhere, pause or disconnect the API, or wipe it.
- **No internet.** The AI service and the API are not on the worker's network. Neither the
  worker's network nor the queue's has a route to the internet.

A decoder flaw exploited by an uploaded file therefore finds no key to forge sign-ins with, cannot
touch user accounts or annotations, and cannot contact an outside server. It can still read every
video on the shared disk, and fill or empty the job queue, which stops uploads from being
processed.

The API itself never decodes uploads on a server:

- A missing thumbnail is requested from the worker, at most once per ten minutes per dataset and
  process. Until it exists, the API answers `404`.
- If the queue does not take a job, the API does not run it either. The upload is kept and
  marked, and the caller gets `503` (`_dispatch_processing` in
  [`media.py`](../backend/src/routes/media.py)).
- In development, the API still processes it itself, unless
  `ANNOTATEHQ_INPROCESS_FALLBACK=false`.

### AI service

- **Clip frames.** Every frame of a propagation clip must have the first frame's dimensions. This
  is checked from the image headers before anything is decoded, since the memory budget is
  computed from one frame size.
- **No CORS.** The service sends no CORS headers. Its only caller is the backend.
- **Fine-tuned models stay in their workspace.** Activating or deleting a fine-tuned model always
  names the workspace it belongs to. Using one does too:
  - `POST /api/ai/segment/point` and `POST /api/ai/video/init` require `workspace_id` whenever
    they include a `finetune_model_id`. Without it, the answer is `400`.
  - The caller must be a member of the organization that owns that workspace, and the model
    must belong to it. A model of
    another workspace answers `404`, the same as one that does not exist (`_assert_model_usable`
    in [`routes/ai.py`](../backend/src/routes/ai.py)).

  A model is trained on one workspace's frames, and its output could reveal them.
- **AI sessions belong to one user.** Each AI session belongs to the user who opened it, recorded
  in Redis ([`services/sam2_gateway.py`](../backend/src/services/sam2_gateway.py)). The
  ownership lasts one hour after the session's last use and is renewed on each request. Another
  user who names the session gets `403`.
- **No database credentials in jobs.** Video-processing job messages contain no database
  credentials.
- **Model lists.** Everyone in a workspace can list its fine-tuned models, because the editor
  picks each label's model from the list. Only managers see who trained a model and on which
  samples.
- **Training examples.** What a training learns from (`GET /api/ai/finetune/examples`) is for
  managers only. It reads every annotator's layer and the final set, which annotators working
  blind are not shown.
  - In the editor (one sample, `sample_id`), a manager or admin assigned to annotate that sample,
    and not to review it, works blind there like anyone else. Only their own shapes on it are
    read, and only when the layer asked for is the default, every layer, their own, or
    themselves as the person. The editor offers them only their own.
  - From the Models page (the whole workspace, or chosen samples), a manager trains on
    whatever layer they choose, samples they annotate included.
  - The label and sample must belong to the workspace (`404` otherwise). One person's layer is
    read from that workspace alone, whoever the person is.
- **Error text.** When the AI service fails with an unexpected error, its own text goes to the
  log, since it can name the service's files and library versions. The person sees a plain
  message that the AI service "could not complete this request". The service's "busy" and "not
  loaded" answers pass through as written.

### HLS serving

Path traversal is blocked by several layers (`_stream_file` in
[`media.py`](../backend/src/routes/media.py)), all behind auth and `authorize_dataset`:

- dataset ids typed as UUIDs;
- `quality.isalnum()`;
- explicit rejection of `..`, `/` and `\` in segment names;
- a `realpath` check that the file is inside the dataset's folder.

### Audit log

Security events go to the log as one line each, on the `annotatehq.audit` logger
([`audit.py`](../backend/src/audit.py)). The events are:

- sign-ins, failed sign-ins and registrations;
- sign-outs;
- a refresh token presented again (what a stolen copy looks like), and a lost reply handed back;
- password and email changes;
- wrong re-entered passwords, and a session locked out of them;
- every change of accounts, members, roles and ownership;
- every deletion of an organization, workspace, dataset, sample or model;
- a model uploaded;
- an AI run started (Track, Detect, TotalSegmentator).

Each line says who (`actor`), from which address (`ip`) and to what. A failed sign-in names the
account by a short keyed fingerprint of the email, not the email itself. `python -m src.cli
email-tag <address>` prints the fingerprint for an address.

Other logging:

- Requests refused by the rate limiter are logged with their address.
- Every access log line includes the address and the signed-in account.
- nginx passes its request id to the API, so nginx's log line and the API's can be matched.
- Database errors in the log name the statement but not its values, unless
  `ANNOTATEHQ_SQL_ECHO` is on.

### Headers

- nginx sets the security headers once for every reply (see
  `frontend/nginx/security-headers.conf`). The API's copies are dropped on the way out, because
  two different `X-Frame-Options` headers leave the choice to the browser.
- The headers include `Strict-Transport-Security`, which a browser obeys only over HTTPS, and a
  `Permissions-Policy` that turns off the camera, microphone and location.
- nginx does not report its version (`server_tokens off`).
- In production the API's own port is not published. Everything reaches the API through nginx.

### Accepted risks

These are deliberate trade-offs. Do not "fix" them without discussion.

- **Registration reveals whether an email exists** (`409` "already exists"), where public
  registration is open (`ANNOTATEHQ_ALLOW_REGISTRATION`, off by default in production). This is
  kept for usability. The timing channel is closed, and the sign-in rate limit bounds probing.
- **No account lockout** after a number of failed logins. The defence is bcrypt, the 12-character
  policy and per-address rate limiting. This was chosen over lockout, because lockout would let
  anyone block a real user's account with a few wrong passwords.
