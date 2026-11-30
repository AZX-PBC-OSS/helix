# Published app contracts

Helix publishes app-facing declarations under [ADR-0056](../adr/0056-published-app-contracts.md).
The implementation lives in `packages/helix-types`; its README documents the
exports and release process. No runtime dependency is imposed on hosted apps.

HTTP types come from the existing app OpenAPI generator. Browser helper results,
manifest update input and manifest read output come from shared Zod contracts.
Generation emits standalone declarations and the manifest update JSON Schema.
The global augmentation is opt-in and reflects conditional helper injection.

The OpenAPI CI step checks declaration freshness. A separate `pack types` job
compiles consumers of the packed package outside the workspace under NodeNext
and bundler resolution, then uploads the checked tarball. The local gate includes
the same packaging check as its `pack-types` step. Generated files are committed;
contract edits regenerate them in the same change. The release workflow publishes
the exact tarball checked by this packaging command.

The package releases independently on `helix-types-v*` tags using npm trusted
publishing. Before the first release, register the package's trusted publisher
against `.github/workflows/release-types.yml`. Release notes identify the source
revision and compatible platform behavior. Publishing is separate from merging.

Runtime validation, SDK retry policy, frameworks, and build presets remain
outside this decision. JSON Schema cannot express custom Zod refinements or
deployment policy. SSE event types and full portal API types remain deferred.
