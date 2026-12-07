# 3. Request Lifecycle

This page follows one authenticated request that changes data, from the browser to the database
and back. The example is **`PUT /api/samples/{id}/status`**, sent when an annotator marks their
sample complete. It passes through every layer of the backend.

## End-to-end sequence

```mermaid
sequenceDiagram
    participant FE as Browser (api/client.ts)
    participant NG as nginx
    participant MW as Middleware stack
    participant RT as routes/samples.py
    participant DEP as dependencies.py
    participant ACC as services/access.py
    participant SVC as services/sample_service.py
    participant DB as Postgres (get_db session)

    FE->>NG: PUT /api/samples/{id}/status  {status:"completed"}  + Bearer JWT
    NG->>MW: proxied to the API (body limit, X-Request-ID)
    MW->>MW: CORS → SecurityHeaders → RateLimit → RequestId → AccessLog → EarlyAuth → ErrorHandler → RejectNul
    MW->>RT: dispatch to update_status()
    RT->>DEP: Depends(get_current_user)  (decode JWT)
    DEP->>DB: load User by sub claim, then commit (connection back to the pool)
    DEP-->>RT: current_user
    RT->>DEP: authorize_sample(db, id, user, require_assigned=True, with_counts=True)
    DEP->>DB: sample + its organization, then its assignments (selectinload)
    DEP->>ACC: member_role(org_id, user)  (remembered for the request)
    DEP->>ACC: get_sample_roles (the caller must have a role on the sample)
    DEP->>DB: annotation counts, issue counts, sent back
    DEP-->>RT: Sample (loaded, authorized)
    RT->>ACC: get_sample_roles + allowed_status_transitions
    ACC-->>RT: permitted (from, to) pairs for this user
    RT->>SVC: update_sample_status(db, sample, "completed", user_id, permitted=...)
    SVC->>DB: advisory lock, re-read status, check transition + role, write + status log
    SVC-->>RT: updated Sample
    RT->>DB: sent back again, blind view of the counts
    RT->>DB: get_db commits when the route returns (rolls back if it raised)
    RT-->>MW: SampleResponse (serialized from ORM)
    MW-->>FE: 200 + JSON (+ X-Request-ID, security headers)
```

## Step by step

### 0. Client side (`frontend/src/api/client.ts`)

The axios request interceptor adds `Authorization: Bearer <accessToken>` to each request, and
renews the token first when it expires within ten seconds. After a `401`, the response
interceptor refreshes the token once and sends the request again. Every caller shares the same
refresh, so no two can revoke each other's single-use refresh token. See
[07](07-frontend-architecture.md#the-api-layer--token-lifecycle) for the details.

### 1. Middleware stack (`backend/src/main.py`, `backend/src/middleware.py`)

In the Docker stack the request first passes through nginx. nginx applies a body limit per route
and sets `X-Request-ID`. For the large-body routes, it checks the token before it reads the body
(see [01](01-system-architecture.md#browser-spa)). The API applies the same limits again,
because in development it can be reached without nginx.

The middlewares are registered with `add_middleware` in `main.py`. Starlette makes the **last one
registered the outermost** layer. A request therefore passes through them in this order:

| Order | Middleware | What it does |
|-------|-----------|----------------|
| outer | `CORSMiddleware` | answers preflight requests and checks allowed origins, methods and headers |
| | `SecurityHeadersMiddleware` | sets CSP, `X-Frame-Options`, HSTS in production, and `Cache-Control: no-store` unless a route sets its own |
| | `RateLimitMiddleware` | counts requests in a sliding window per client in Redis and answers `429` when the limit is passed. Failed sign-ins, token refresh, uploads and reprocessing, exports, member adds, video streams and everything else have separate budgets (see [04](04-auth-and-authorization.md#security-posture-auth--upload-surface)) |
| | `RequestIdMiddleware` | assigns or sanitizes `X-Request-ID`, and binds it and the client address to the request for logging |
| | `AccessLogMiddleware` | writes one log line per request: address, user, status, latency, method, path. Successful video stream reads are not logged |
| | `EarlyAuthMiddleware` | refuses a write (POST, PUT, PATCH, DELETE) that has no valid access token, **before its body is read**. Details below the table |
| | `ErrorHandlerMiddleware` | turns any uncaught error into a `500 {"detail": "Internal server error", "request_id": ...}`. The log line with the traceback has the same id |
| inner | `RejectNulMiddleware` | answers `422` to a JSON body that contains the NUL character or half of a surrogate pair, or to a query string with a NUL. Postgres cannot store these |

`EarlyAuthMiddleware` also limits request bodies (see
[04](04-auth-and-authorization.md#security-posture-auth--upload-surface)):

- The public auth routes (login, register, refresh, logout) do not need a token. Their bodies are
  capped at 16 KB, and a larger body gets `413`.
- Every other write has a body limit per route.
- Bodies over 1 MB wait for one of a few slots per process. If no slot frees up in time (30 s, or
  120 s on the AI routes), the answer is `503` "Server busy, please retry".

Starlette also adds its own `ServerErrorMiddleware` outside this set and its
`ExceptionMiddleware` inside it.

### 2. Routing & input validation

FastAPI matches the path to `update_status` in
[`routes/samples.py`](../backend/src/routes/samples.py). A body that is not JSON at all is
refused at once. Otherwise FastAPI first runs the route's dependencies, `get_current_user`
(step 3) included, then checks the path and the body against `SampleStatusRequest`
([`schemas/sample.py`](../backend/src/schemas/sample.py)). A body that does not match gets `422`
before the route function runs.

The `422` names each field and what is wrong with it, without repeating the value sent
(`validation_error` in `main.py`), so a password in a refused body is never sent back.

### 3. Authentication: `get_current_user` (`dependencies.py`)

`get_current_user` is a FastAPI dependency. It decodes the bearer JWT
(`decode_token(..., expected_type="access")`) and loads the `User`. It answers `401` when:

- the token is invalid or expired;
- the user is missing or inactive;
- the token's **`pwc` claim** no longer matches the account.

The `pwc` claim is the account's password-change stamp (`password_changed_at`) at the time the
token was made. A password change or an email change moves the stamp. This is how "change
password logs out everywhere" works without server-side session storage (see
[04](04-auth-and-authorization.md#level-1-authentication-jwt)).

The dependency also records two things for later use: the token's sign-in session (`sid`), which
the password re-check counts against, and the user, for the request's log lines.

### 4. Authorization: `authorize_sample` (`dependencies.py`)

The route calls
`authorize_sample(db, sample_id, current_user, require_assigned=True, with_counts=True)`.

1. One query reads the sample and the organization that owns it, through its dataset and
   workspace. `selectinload` sends a second query with it that reads the sample's assignments.
   The organization is remembered until the session next writes or commits
   (`access.remember_organization`, see
   [04](04-auth-and-authorization.md#the-request-scoped-memo)).
   A missing sample gets `404` here.
2. `_assert_org_access` checks the caller's access to the organization. It returns at once for a
   superuser. Otherwise it looks up the caller's **organization role** (`access.member_role`,
   remembered in the same way). It answers `403` if they are not a member, or not a
   manager when `require_manage=True`.
3. With `require_assigned=True`, a caller who is not a superuser must also have a role on the
   sample (`access.get_sample_roles`): annotator, reviewer or manager. Otherwise the answer is
   `403`.
4. `with_counts=True` adds what a `SampleResponse` shows besides its columns: annotation counts,
   open issue counts, and whether the sample was sent back for changes.

`authorize_sample` **returns the loaded `Sample`**, so the route does not query it again. See
[04-auth-and-authorization.md](04-auth-and-authorization.md) for the full model.

### 5. Domain permission check (`services/access.py`)

For a status change, the route then calls two functions:

- `access.get_sample_roles(...)` returns the roles the user has *on this sample*: annotator,
  reviewer or manager.
- `access.allowed_status_transitions(...)` returns the `(from, to)` pairs that this set of roles
  may perform. A manager or superuser who does not annotate the sample has no restriction.

The route does not refuse anything itself. It passes the allowed pairs to the service, which
checks them under the sample's lock (step 6). As a result:

- asking for the status a sample already has succeeds;
- a move the state machine never allows gets `400`;
- only a move the caller's role may not make gets `403`.

### 6. Business logic + DB write (`services/sample_service.py`)

`update_sample_status` does the following:

1. It takes a **Postgres advisory lock** on the sample (`_locks.acquire_live_sample_lock`), so
   two concurrent transitions cannot race. It waits at most 5 s, then answers `503` ("This sample
   is busy with another change. Try again in a moment."). It answers `404` if the sample was
   deleted in the meantime.
2. It re-reads the status under the lock.
3. It records the annotator's own completion. The sample becomes completed only once every
   assigned annotator has marked their part.
4. It checks the transition against the state machine and against the caller's allowed pairs.
5. It updates the status and adds a `SampleStatusLog` row for the audit trail.

Approving also checks that the final set is up to date, and answers `409` otherwise.

### 7. Transaction boundary (`db/session.py`)

The session comes from `get_db` ([`backend/src/db/session.py`](../backend/src/db/session.py)).
This dependency yields an `AsyncSession` to the route. It **commits after the route returns, or
rolls back if the route raised**. Most services call `flush()` to get generated ids during the
request without committing, and leave the commit to `get_db`. So a handler that raises after a
partial write leaves the database unchanged. Some routes commit earlier themselves, for example
before a slow wait or before removing files. What they committed stays if a later step fails.

By default FastAPI runs the code after `yield` only once the response has been sent. The browser
could then receive a `200` before the write was saved:

- a request sent straight after, to another worker for example, would not see the change yet;
- a commit that failed afterwards would leave the browser believing in a change that never
  happened.

Every route therefore declares the session as `Depends(get_db, scope="function")`. The `scope`
makes FastAPI end the dependency, and so commit, when the route function returns and before the
response is sent. A failed commit is then an ordinary error response.
[`tests/test_saved_before_reply.py`](../backend/tests/test_saved_before_reply.py) checks the
timing: it delays the commit and looks at the database when the reply starts. It also checks that
no route declares the session without the scope.

#### Returning connections to the pool

A session keeps a pooled connection for as long as its transaction is open, and reading the
signed-in user opens a transaction. So `get_current_user` ends that read-only transaction once
the user is loaded, which returns the connection to the pool. The route's first query takes a
connection again.

Routes that then wait on another service call `release_transaction(db)` from `dependencies.py`
after their permission checks. The AI and detection routes do this, among others, because they
may wait up to ten minutes for the AI service. A handful of such waits, each keeping a
connection, could leave no connection for anyone else.

If no connection comes free within 30 s, the request gets `503` with the message "The server is
busy. Nothing was changed: try again in a moment.", a `Retry-After` header and the code
`server_busy`. The handler is `server_busy` in `main.py`.

### 8. Response serialization

The route returns the ORM `Sample`, and FastAPI serializes it through `SampleResponse`. Fields
beyond the columns come from model properties that never trigger a lazy load:

- `annotation_counts` and `issue_count`, filled in by `authorize_sample`;
- `assignments`, read from the assignments loaded with the sample;
- `sent_back`. The route works it out again after the status change, so the response shows a
  send-back made by this request.

On a sample the caller annotates blind, the counts, the time, the last frame and the open
issues become the caller's own (`apply_blind_view`). See [05-data-model.md](05-data-model.md#computed-properties).

## Refusals and their codes

When a client acts on a refusal, the refusal includes a machine-readable code next to its
message. Clients decide what to do from the code only, so the message wording can change. A
refusal that no client acts on has no code.

- The API answers `{"detail": "<message>", "code": "<code>"}`.
- The AI service answers `{"error": "<message>", "code": "<code>"}`.

Each side defines its codes in one file:
[`backend/src/error_codes.py`](../backend/src/error_codes.py),
[`infrastructure/sam2-service/error_codes.py`](../infrastructure/sam2-service/error_codes.py)
and [`frontend/src/lib/errorCodes.ts`](../frontend/src/lib/errorCodes.ts). The frontend file lists
only the codes the app acts on.

In the backend, a route raises `Refusal(status, message, code)`, which is an `HTTPException`
with a code. A service raises `ServiceRefused(message, status, code)`
([`services/errors.py`](../backend/src/services/errors.py)). One exception handler in `main.py`
(`refused`) turns both into the reply.

[`services/sam2_gateway.py`](../backend/src/services/sam2_gateway.py) reads the AI service's code.
It:

- passes on a `503`'s code with the `Retry-After` header;
- answers a refusal of the input with a `422` and a plain message;
- gives a message of its own when the AI service runs out of memory.

The tracking and detection workers read the same codes
([`services/tracking_ai.py`](../backend/src/services/tracking_ai.py)). The frontend reads a code
with `errorCode` ([`lib/apiErrors.ts`](../frontend/src/lib/apiErrors.ts)). A toast that reports a
failed request keeps the code (`add(type, message, { cause })` in
[`stores/toastStore.ts`](../frontend/src/stores/toastStore.ts)).

| Code | Status | Given when | What the client does |
|------|--------|------------|----------------------|
| `not_authenticated` | 401 | no session token, or one that is invalid, expired or revoked | says "Your session could not be renewed", and removes these toasts once the user signs in again |
| `not_member` | 403 | the user is not a member of the organization | fetches the organizations again; Settings says the role changed |
| `insufficient_role`, `owner_only` | 403 | the user's role is too low, or only the owner may do this | Settings fetches the organization again and says the role changed |
| `password_required` | 403 | a managing role is given, or an admin action is taken, without the password | the Members tab asks for the password |
| `organization_not_found`, `workspace_not_found`, `dataset_not_found` | 404 | it does not exist, often because it was deleted elsewhere a moment ago | fetches the organizations again; when the organization itself is gone, its error toasts are removed |
| `sample_in_review`, `sample_approved` | 409 | a sample's annotators are changed under review or once approved | shows the server's message rather than "someone changed the assignments" |
| `stale_save` | 409 | a save from a page older than the stored annotations (the detail is an object listing them) | the editor offers to load the newer version or save over it |
| `label_gone`, `label_kind_changed` | 400 | annotations use a deleted label, or one whose type changed | the editor fetches the labels again |
| `already_processing` | 409 | an upload while the dataset's video is being processed | the upload panel checks whether its own copy went in |
| `server_busy` | 503 | no database connection came free in 30 s | an AI request counts it as busy, not starting up |
| `ai_busy` | 503 | the AI service has no memory free right now (with `Retry-After`) | waits and retries; AI Segment says the AI is busy; Propagate says a training may be using the memory |
| `ai_starting`, `model_not_loaded`, `ai_unreachable` | 503 | the AI service is starting, cannot load its model, or cannot be reached (the last one comes from the gateway) | an AI request counts it as starting up |
| `model_not_found` | 404 | a fine-tuned model or detector was deleted | the editor drops the label's model pairing; Detect reloads its detector list; the detection worker stops the run with a message |
| `session_not_found`, `job_not_found` | 404 | the AI service no longer knows the video session or job | the tracking worker starts the chunk again |
| `too_many_frames` | 400 | a clip has more frames than fit in the AI service's memory (with `frames` and `max_frames`) | the tracking worker tries fewer frames |
| `out_of_memory` | 500, or a job's error | the AI service ran out of memory during the work | the gateway gives its own message; the tracking worker tries fewer frames |
| `bad_image`, `image_too_large`, `bad_frame`, `frame_not_in_clip`, `no_prompt` | 500 or 400 from the AI service, 422 from the API | a picture, clip frame or video prompt the AI service cannot use | the gateway answers a `422` with a plain message |
| `email_double_dot`, `email_edge_dot`, `email_reserved`, `email_too_long`, `email_invalid` | 422, on the email field's entry of the detail list | an email address was refused, for the reason email-validator gives | the form says what is wrong in the app's own words |

## Structure of a protected endpoint

Almost every route follows this shape:

```python
@router.<verb>("/...")
async def handler(
    body: <Schema>,
    user = Depends(get_current_user),
    db = Depends(get_db, scope="function"),
):
    resource = await authorize_<organization|workspace|dataset|sample>(db, id, user, require_manage=<bool>)
    # optional: a shared guard from dependencies.py (assert_writable, ...)
    # optional: finer domain check via services/access.py
    result = await <service>.<operation>(db, resource, ...)
    return result   # get_db commits when this returns, before the reply is sent
```

Read-only endpoints skip the domain check. Manager-only endpoints pass `require_manage=True`.
