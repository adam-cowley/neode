# Security policy

## Supported versions

Security fixes land on the current `1.0.0-next` line and the first stable `1.x` release.
Earlier lines (0.x) are not maintained.

## Reporting a vulnerability

Please report suspected vulnerabilities **privately** — do not open a public issue.

- Use GitHub's private vulnerability reporting: **Security → Report a vulnerability** on
  the [neode repository](https://github.com/adam-cowley/neode/security/advisories/new).
- Include the affected version, the API call (or HTTP request, for `neode/express`) that
  reaches the problem, the input you used, and the Cypher the library generated if you have it
  (the `QUERY_EXECUTED` event reports every statement).

You can expect an acknowledgement within a few days. Confirmed issues are fixed on the
supported line, released with a changeset naming the fix, and published as a GitHub security
advisory (with a CVE requested where it applies).

## What counts

In scope — the library renders something it should have escaped, validated or filtered:

- an identifier (label, relationship type, property key, order field, direction, limit, degrees,
  alias, index name) that reaches a statement without going through `quote` / `safeKey` /
  `quoteLabel(s)` / the `assert*` validators — including encoding tricks such as the Cypher
  unicode escape for a backtick (`\u0060`);
- a public read that can be made to skip a named read filter (tenancy, soft delete);
- the bundled `neode/express` router exposing hidden / protected data, letting a request body set
  library-managed state, or reaching a destructive call.

Out of scope — documented trusted-input channels: `whereRaw()`, `setExpr()`, `RawExpression`,
`@Expression`, `@Filter({ where })`, `@Derived({ cypher })`, `Builder#orderBy()` field terms,
`runCypherScript()` and the Builder's DDL helpers render verbatim by design. See
[Handling untrusted input](README.md#handling-untrusted-input) for what stays the caller's job.
