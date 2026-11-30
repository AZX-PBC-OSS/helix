# Helix app types

Install `@azx-pbc/helix-types` as a development dependency. This package has no
runtime dependencies or client implementation.

Import named types from the root, or `paths`, `operations` and `components`
from `@azx-pbc/helix-types/api`. Ordinary fetch responses still need validation.

Opt into browser globals in a declaration file:

```ts
import type {} from "@azx-pbc/helix-types/global";
```

Check that `window.helix` exists before calling `connect`: the manifest must grant
the helper. Installing types does not inject it.

`ManifestUpdate` describes the input to the portal manifest PUT endpoint.
`AppManifest` describes its read representation, including computed fields.
Configure your editor's JSON schema association to use
`node_modules/@azx-pbc/helix-types/generated/manifest.schema.json` for a local
manifest-update document. This does not add a file-based deployment mechanism.
Visibility changes use a separate endpoint.

JSON Schema provides structural editor checks. Server-side refinements,
approval policy, available model/provider names and capability checks remain
authoritative. Arbitrary app-data and upstream bodies remain unknown. Individual
SSE events and the full portal API are not included.

Generated contracts describe the source revision of the package release tag,
not every Helix deployment. Pin a compatible package version; a successful
typecheck does not prove that a capability is enabled.

Maintainers run `pnpm app-types` after contract changes and commit the output.
Release notes must identify the platform source revision and compatibility
changes. The package follows independent semantic versioning.

Run `pnpm --filter @azx-pbc/helix-types check` for generated-file freshness,
and `pnpm --filter @azx-pbc/helix-types test:package` for packed-consumer checks.
The latter accepts `--out /path/to/helix-types.tgz` to retain the validated tarball.
The full local gate runs both; CI separates freshness from its `pack types`
artifact job, and the release workflow publishes the validated tarball.
