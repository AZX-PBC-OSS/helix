# 0056. Publish app-facing types and manifest JSON Schema

**Status:** Accepted (2026-11-30).

**Related:** ADR-0054 (OpenAPI from route contracts), ADR-0032 (npm distribution).
**Implementation:** [Published app contracts](../design/published-app-contracts.md).

## Context

Hosted apps need TypeScript declarations for the gateway and the injected
browser helper. Examples currently copy the helper declarations. Helix already
owns the Zod contracts and generated OpenAPI document, so app authors should not
have to reproduce these definitions.

This decision builds on Ekongi Yancy's
[Helix app-kit proposal](https://github.com/AZX-PBC-OSS/helix/blob/7fcddeeeb970cbf3848ff0365d2176e86efd833f/docs/adr/0055-helix-app-kit.md),
developed from AZX's app-factory concept work. That design identified duplicated
gateway clients and browser-helper declarations across apps and proposed shared
distribution to prevent drift.

This ADR adopts the contract-publication subset of that work. The original
proposal also covers a client runtime, presets, build tooling and a template;
those remain separate proposals and are not accepted by this decision.

## Decision

Publish `@azx-pbc/helix-types` independently, with no runtime dependencies.

- Generate HTTP declarations from the app OpenAPI document. Export operation
  maps and convenient named types.
- Generate browser helper result types from the existing consent contract.
  Provide an opt-in Window augmentation that makes `helix` optional, matching
  manifest-controlled injection.
- Publish separate manifest read and update types. Generate JSON Schema for
  the update request's input shape, including optional defaulted fields.
  This schema supports editor checks; it introduces no manifest-file deployment
  behavior and does not replace server validation or approval policy.
- Emit standalone declarations with no private-package or Zod imports.
  Arbitrary app data and upstream response bodies retain their unknown types.
- Commit generated artifacts and check freshness with the existing OpenAPI gate.
  Compile the packed package outside the workspace under NodeNext and bundler
  resolution, and check representative manifest inputs against the JSON Schema.
- Release with independent semantic versions and a dedicated trusted-publishing
  workflow. Release notes identify the source revision and compatibility changes.

Contract changes update these artifacts in the same PR. Package installation
does not inject helpers, validate responses, or establish deployment capability
availability. Custom schema refinements remain server-side requirements.

## Consequences

Helix maintains an additional public compatibility surface and release process.
Apps can consume types without adopting a client runtime or framework. The
examples consume the shared helper declarations rather than maintaining copies.

Runtime validators, client behavior, retries, error mapping, framework presets,
templates and build tools are outside this decision. Full portal API types and
individual SSE event declarations are deferred.

## Alternatives

Publishing the private shared package would expose server-oriented modules and
dependencies. Copying declarations into each app would retain the drift problem.
Requiring the broader app kit would couple this independently useful surface to
unsettled runtime and tooling decisions.
