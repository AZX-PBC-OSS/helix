# Enforce credential destinations

Perform this procedure per install. The one-time conversion accepts current
effective static fetch destinations, including ones supplied at app creation.
It reads capability and secret metadata. A fresh installation has no legacy
bindings to convert.

1. Pause app creation, app lifecycle, manifest, approval, secret and grant writes,
   and drain in-flight writes. Apply the portal migration. Deploy the updated portal writer and drain all old
   portal replicas. Keep existing egress serving until the conversion finishes.
   Verify that egress receives the same four operator settings as edge and the dev
   gateway: `EDGE_LLM_ENDPOINT`, `EDGE_LLM_ANTHROPIC_CONNECTION`,
   `EDGE_LLM_OPENAI_ENDPOINT`, and `EDGE_LLM_OPENAI_CONNECTION`. The Azure
   template supplies these from its resolved vendor configuration. For local
   overrides, export them in the environments of all three processes. Each production
   endpoint must be a bare HTTPS origin. Configure vendor paths separately.
2. With writes still paused, from the new
   portal image with its runtime DSN, run
   `pnpm --filter @azx-pbc/portal db:credential-destinations`. Review the
   per-app, origin and environment results. `carry_forward` identifies legacy
   statics to pin, `approved` an existing matching pin, `remove` an obsolete pin,
   and `review` a connection that needs attention. Archived apps receive no new
   pins. Missing identities, changed pins, and unapproved OAuth credentials
   need the regular manifest approval flow. An app-level review without an origin
   indicates an unreadable fetch manifest. Repair its stored capability under
   operator control, verify the approved destinations, and repeat preflight. Apply
   rolls back if any fetch manifest is unreadable. An empty list means no changes.
3. Run `pnpm --filter @azx-pbc/portal db:credential-destinations --apply`.
   Compare the results with preflight. The writes and consumption of the one-time
   authorization commit together. Retry a failed transaction. After a successful
   commit a repeat invocation returns an empty list.
4. Replace all egress replicas. Exercise an approved fetch and each configured LLM
   family using test credentials. Check the egress proxy spans for unexpected
   `credential_not_authorized` refusals. Resume writes and resolve review items
   by resubmitting their manifests for approval.
5. Prefer fixing configuration or approvals while enforcement remains active.
   Rolling back egress restores the arbitrary-recipient exposure. Quiesce
   credential-bearing traffic during such a rollback. An old portal writer can
   also erase static pins when approving a replacement. Restore the current
   writer and reapprove affected bindings before resuming enforced traffic.
