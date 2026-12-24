Sources: ECC skills/api-design @ 4adeee67 (MIT), merged and shortened.

# HTTP API: routes, handlers, controllers

Read the existing routes, schemas, auth, error envelope, naming and versioning first. They beat the advice below. Do not push REST style onto an established RPC, GraphQL, webhook or framework-native contract.

Contract: before coding, state the caller, the resource or operation, the trust boundary, who may do it, the request and response shape, the errors, the side effects and the compatibility need.

Methods: `GET` reads with no side effects. `POST` creates or triggers. `PUT` replaces (idempotent). `PATCH` updates part. `DELETE` removes (idempotent for the client). Nouns for resources, the existing path style. Action endpoints only when the operation is not a create or a state change.

Input, before business logic:
- Validate body, path, query, headers, content type, size, formats, ranges, enums and cross-field rules. Reject unknown fields if the current API does.
- Tell malformed input (400) from valid input that breaks a business rule (409, or 422 where the API already uses it).
- Never trust client-sent identity, owner, role, tenant, price or derived fields.
- Authenticate, then authorize the exact resource and action on the server. The UI is not a check. Keep to the project's policy on 403 versus 404.

Output:
- Follow the existing envelope. Return only the fields the caller needs.
- Never expose stack traces, SQL errors, internal class names or credentials.
- Status codes (project mapping first): 200 read or update, 201 created (with location), 202 async accepted, 204 no body, 400, 401, 403, 404, 409, 422, 429 with retry hint, 5xx for server or upstream failure. Not 200 for every outcome.
- Errors carry a stable machine code and a safe message. Add field detail only when the caller can act on it.

Collections: use the existing pagination. Cursor for large or changing data, offset for small stable lists. Cursors are opaque and validated. Deterministic order with a unique tie-breaker, bounded page size, allow-listed filter and sort fields.

Reliability:
- Retried creates and payment-like calls use the project's idempotency key, bound to caller plus normalized request. Reject reuse with a different payload.
- Set timeouts on upstream calls. Never retry a non-idempotent call without a safe protocol.
- Webhooks: verify the signature, block replay, cap payload size, process idempotently, acknowledge as the sender expects.

Compatibility: add optional fields, read tolerantly. Renaming, removing, retyping, tightening validation, changing nullability or changing status or error meaning breaks callers. Treat each as a breaking change, follow the project's versioning, and update OpenAPI or contract files that live in the repo.

Avoid: secrets or sensitive ids in URLs, client-controlled SQL fragments, a second envelope beside the existing one, new rate-limit, cache or versioning layers nobody asked for.

Test: success, unauthenticated, forbidden, invalid input, not found, conflict, retry or idempotency, page boundary, upstream failure.
