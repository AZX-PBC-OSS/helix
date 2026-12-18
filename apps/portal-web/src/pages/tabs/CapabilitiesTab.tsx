import { SERVICE_ACCOUNT_WARNING } from "@azx-pbc/shared";
import { useMemo, useState } from "react";
import {
  Box,
  Button,
  Center,
  Code,
  Grid,
  Group,
  Loader,
  NumberInput,
  Select,
  Stack,
  Switch,
  TagsInput,
  Text,
  TextInput,
} from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import {
  BASELINE_DOLLARS_PER_DAY,
  DEFAULT_LLM_DOLLARS_PER_DAY,
  BASELINE_WRITES_PER_DAY,
  isValidDataKey,
  isValidServiceWorkerScope,
  type App,
  type Capabilities,
  type CatalogueProvider,
  type FetchConnection,
  visibilityLabel,
} from "@azx-pbc/shared";
import { useSetManifest } from "../../api/mutations";
import { manifestQuery } from "../../api/queries";
import { useAuth } from "../../auth/AuthProvider";
import { Icon } from "../../components/Icon";
import { CapBlock, Eyebrow, Hint, ToneBadge } from "../../components/primitives";
import { useCatalogue } from "../../lib/catalogue";
import { ModelAllowlist } from "../../components/ModelAllowlist";
import { fmtUsd } from "../../lib/format";
import { JobsCard } from "./JobsCard";
import { SecretsCard } from "./SecretsCard";

/**
 * The §6.3 capability manifest editor, backed by the real
 * `GET`/`PUT /api/v1/apps/:slug/manifest` API. Edits the grants the M4 gateway
 * enforces. Baseline edits apply immediately on save; above-baseline grants
 * (arbitrary MCP servers, external origins, off-catalogue models, LLM budgets
 * over ${BASELINE_DOLLARS_PER_DAY}/day) open an admin-approval request — the
 * classifier (`@azx-pbc/shared` `classifyChange`) draws that line, and the
 * `pending` banner below reports when a save lands one.
 */

/** The 3-way credential select's values (spec decision 28). */
type CredentialMode = "none" | "secret" | "provider";

/**
 * One origin row's editor state. The credential MODE is the select; the mode
 * decides which sibling control renders, so an origin can never carry both a
 * stored secret and a provider at once — exclusivity is structural (spec
 * decision 28), not a validation error.
 */
interface OriginDraft {
  origin: string;
  credential: CredentialMode;
  /** Stored-secret mode: the connection name ("" while freshly selected). */
  connection: string;
  /** Provider mode: the bound catalogue ref (null while unchosen). */
  provider: string | null;
  /** Provider mode: the app's dependency hint — a manifest field, nothing more. */
  required: boolean;
}

/** Normalized, comparable view of a Capabilities grant for the editor state. */
interface Draft {
  models: string[];
  dollarsPerDay: number | undefined;
  /** §3.1 per-user private store. */
  dataUser: boolean;
  /** §3.2 append-only collections (write-from-app, owner reads via portal). */
  collections: string[];
  /** §3.3 world-readable shared keys. */
  sharedRead: string[];
  /** §3.3 app-writable shared keys. */
  sharedWrite: string[];
  /** ADR-0042: every key starting with one of these prefixes is shared-readable. */
  sharedReadPrefixes: string[];
  /** ADR-0042: every key starting with one of these prefixes is shared-writable. */
  sharedWritePrefixes: string[];
  /** Per-app daily data-write budget; required alongside write prefixes (ADR-0042 review finding 3). */
  dataWritesPerDay: number | undefined;
  dataBytesPerDay: number | undefined;
  mcp: string[];
  externalOrigins: string[];
  /** Background jobs (ADR-0001): the qualified job types the app may submit. */
  jobsTypes: string[];
  /** Fetch-proxy: proxied origins, each through the 3-way credential select. */
  fetchOrigins: OriginDraft[];
  /** Injected helpers — two independent sub-options. */
  shimFetch: boolean;
  shimConnect: boolean;
  fetchRequestsPerDay: number | undefined;
  /** Offline (ADR-0035): the worker's scope prefix; undefined = no grant. */
  offlineScope: string | undefined;
}

/** Default offered when the offline toggle is switched on. */
const DEFAULT_OFFLINE_SCOPE = "/app/";

/**
 * A stored origin's editor state, legacy-safe: a provider binding reads its
 * ref and dependency hint, a secret binding its connection name, and anything
 * else is the keyless mode. The parse keeps the legacy boolean shim
 * synchronized with the first-class block, so the two helper switches read
 * either spelling identically.
 */
function toOriginDraft(o: FetchConnection): OriginDraft {
  if (o.provider !== undefined) {
    return {
      origin: o.origin,
      credential: "provider",
      connection: "",
      provider: o.provider,
      required: o.required ?? false,
    };
  }
  if (o.connection !== undefined) {
    return {
      origin: o.origin,
      credential: "secret",
      connection: o.connection,
      provider: null,
      required: false,
    };
  }
  return { origin: o.origin, credential: "none", connection: "", provider: null, required: false };
}

function toDraft(c: Capabilities): Draft {
  return {
    models: c.llm?.models ?? [],
    dollarsPerDay:
      c.llm?.dollarsPerDay ?? (c.llm?.models.length ? DEFAULT_LLM_DOLLARS_PER_DAY : undefined),
    dataUser: c.data?.user ?? false,
    collections: c.data?.collections ?? [],
    sharedRead: c.data?.sharedRead ?? [],
    sharedWrite: c.data?.sharedWrite ?? [],
    sharedReadPrefixes: c.data?.sharedReadPrefixes ?? [],
    sharedWritePrefixes: c.data?.sharedWritePrefixes ?? [],
    dataWritesPerDay: c.data?.writesPerDay,
    dataBytesPerDay: c.data?.bytesPerDay,
    mcp: c.mcp,
    externalOrigins: c.externalOrigins,
    jobsTypes: c.jobs?.types ?? [],
    fetchOrigins: (c.fetch?.origins ?? []).map(toOriginDraft),
    shimFetch: c.shim?.fetch ?? c.fetch?.shim ?? false,
    shimConnect: c.shim?.connect ?? false,
    fetchRequestsPerDay: c.fetch?.requestsPerDay,
    offlineScope: c.offline?.scope,
  };
}

function hasDataGrant(d: Draft): boolean {
  return (
    d.dataUser ||
    d.collections.length > 0 ||
    d.sharedRead.length > 0 ||
    d.sharedWrite.length > 0 ||
    d.sharedReadPrefixes.length > 0 ||
    d.sharedWritePrefixes.length > 0 ||
    d.dataWritesPerDay !== undefined ||
    d.dataBytesPerDay !== undefined
  );
}

/**
 * The wire origin from one editor row. The select's mode picks the single
 * credential source; an incomplete row (no origin) is not a grant and drops,
 * as it always has.
 */
function originFromDraft(o: OriginDraft): FetchConnection | null {
  const origin = o.origin.trim();
  if (origin === "") return null;
  if (o.credential === "provider" && o.provider !== null) {
    return { origin, provider: o.provider, ...(o.required ? { required: true } : {}) };
  }
  if (o.credential === "secret" && o.connection.trim() !== "") {
    return { origin, connection: o.connection.trim() };
  }
  return { origin };
}

/** Build the wire Capabilities from the editor draft, omitting empty blocks. */
function fromDraft(d: Draft): Capabilities {
  return {
    ...(d.models.length || d.dollarsPerDay !== undefined
      ? {
          llm: {
            models: d.models,
            ...(d.dollarsPerDay !== undefined ? { dollarsPerDay: d.dollarsPerDay } : {}),
          },
        }
      : {}),
    ...(hasDataGrant(d)
      ? {
          data: {
            user: d.dataUser,
            collections: d.collections,
            sharedRead: d.sharedRead,
            sharedWrite: d.sharedWrite,
            sharedReadPrefixes: d.sharedReadPrefixes,
            sharedWritePrefixes: d.sharedWritePrefixes,
            ...(d.dataBytesPerDay !== undefined ? { bytesPerDay: d.dataBytesPerDay } : {}),
            ...(d.dataWritesPerDay !== undefined ? { writesPerDay: d.dataWritesPerDay } : {}),
          },
        }
      : {}),
    ...(() => {
      const origins = d.fetchOrigins
        .map(originFromDraft)
        .filter((o): o is FetchConnection => o !== null);
      return origins.length || d.shimFetch || d.fetchRequestsPerDay !== undefined
        ? {
            fetch: {
              // The synchronized legacy view rides beside the first-class block
              // below — a consumer applying a shim change writes BOTH views
              // (the parse OR-merges, so they agree).
              shim: d.shimFetch,
              origins,
              ...(d.fetchRequestsPerDay !== undefined
                ? { requestsPerDay: d.fetchRequestsPerDay }
                : {}),
            },
          }
        : {};
    })(),
    // Injected helpers are first-class: the editor writes
    // only the new form, and the server's parse re-synchronizes the legacy
    // boolean the edge's per-block fetch read consumes.
    ...(d.shimFetch || d.shimConnect
      ? { shim: { fetch: d.shimFetch, connect: d.shimConnect } }
      : {}),
    ...(d.offlineScope !== undefined ? { offline: { scope: d.offlineScope } } : {}),
    mcp: d.mcp,
    externalOrigins: d.externalOrigins,
    // A jobs block exists only while it names a type — removing the last one
    // removes the grant (the parse refuses an empty block).
    ...(d.jobsTypes.length > 0 ? { jobs: { types: d.jobsTypes } } : {}),
  };
}

function renderYaml(app: App, d: Draft): string {
  const lines = [
    `app: ${app.slug}`,
    // The same `group:a,b` shorthand the CLI parses and the approvals diff shows,
    // rendered from one place so the three can't drift apart.
    `visibility: ${visibilityLabel(app.visibility)}`,
    `capabilities:`,
  ];
  if (d.models.length || d.dollarsPerDay !== undefined) {
    lines.push(`  llm:`);
    lines.push(`    models: [${d.models.join(", ")}]`);
    if (d.dollarsPerDay !== undefined) lines.push(`    dollars_per_day: ${d.dollarsPerDay}`);
  }
  if (hasDataGrant(d)) {
    lines.push(`  data:`);
    if (d.dataUser) lines.push(`    user: true`);
    if (d.collections.length) lines.push(`    collections: [${d.collections.join(", ")}]`);
    if (d.sharedRead.length) lines.push(`    shared_read: [${d.sharedRead.join(", ")}]`);
    if (d.sharedWrite.length) lines.push(`    shared_write: [${d.sharedWrite.join(", ")}]`);
    if (d.sharedReadPrefixes.length)
      lines.push(`    shared_read_prefixes: [${d.sharedReadPrefixes.join(", ")}]`);
    if (d.sharedWritePrefixes.length)
      lines.push(`    shared_write_prefixes: [${d.sharedWritePrefixes.join(", ")}]`);
    if (d.dataWritesPerDay !== undefined)
      lines.push(`    writes_per_day: ${d.dataWritesPerDay.toLocaleString()}`);
  }
  lines.push(`  mcp: [${d.mcp.join(", ")}]`);
  lines.push(`  external_origins: [${d.externalOrigins.join(", ")}]`);
  if (d.jobsTypes.length) {
    lines.push(`  jobs:`);
    lines.push(`    types: [${d.jobsTypes.join(", ")}]`);
  }
  const proxied = d.fetchOrigins
    .map(originFromDraft)
    .filter((o): o is FetchConnection => o !== null);
  if (proxied.length || d.fetchRequestsPerDay !== undefined) {
    lines.push(`  fetch:`);
    if (d.fetchRequestsPerDay !== undefined)
      lines.push(`    requests_per_day: ${d.fetchRequestsPerDay.toLocaleString()}`);
    if (proxied.length) {
      lines.push(`    origins:`);
      for (const o of proxied) {
        const annotation =
          o.provider !== undefined
            ? `  (provider: ${o.provider}, ${o.required ? "required" : "optional"})`
            : o.connection !== undefined
              ? `  (secret: ${o.connection})`
              : "";
        lines.push(`      - origin: ${o.origin}${annotation}`);
      }
    }
  }
  if (d.offlineScope !== undefined) {
    lines.push(`  offline:`);
    lines.push(`    scope: ${d.offlineScope}`);
  }
  // The first-class shim block: rendered from the merged
  // grant, so a legacy boolean-shim app projects the same block as a new-form
  // one — the projection writes only the new form, for both.
  if (d.shimFetch || d.shimConnect) {
    lines.push(`  shim:`);
    lines.push(`    fetch: ${d.shimFetch}`);
    lines.push(`    connect: ${d.shimConnect}`);
  }
  return lines.join("\n");
}

export function CapabilitiesTab({ app }: { app: App }) {
  const { authenticated, login, loginAvailable } = useAuth();
  const manifest = useQuery(manifestQuery(app.slug));
  const setManifest = useSetManifest();
  const { catalogue } = useCatalogue();

  const [draft, setDraft] = useState<Draft | null>(null);
  // Sync the editor to fresh server state by adjusting state during render
  // (React's endorsed alternative to a setState-in-effect): when the fetched
  // capabilities reference changes — first load, or a refetch after save
  // invalidates the query — reseed the draft. react-query's structural sharing
  // keeps the reference stable across unrelated re-renders, so in-progress
  // edits survive.
  const [syncedFrom, setSyncedFrom] = useState<Capabilities | null>(null);
  if (manifest.data && manifest.data.capabilities !== syncedFrom) {
    setSyncedFrom(manifest.data.capabilities);
    setDraft(toDraft(manifest.data.capabilities));
  }

  const dirty = useMemo(() => {
    if (!draft || !manifest.data) return false;
    return JSON.stringify(draft) !== JSON.stringify(toDraft(manifest.data.capabilities));
  }, [draft, manifest.data]);

  const needsApproval = manifest.data?.secretBindings?.some(
    (binding) => !binding.effective && !binding.missing && !binding.pending,
  );

  // The provider catalogue (GET /api/v1/capabilities at runtime — no
  // build-time provider config), grouped by reference: the raw rows are
  // env-pinned and a ref may exist in both tiers, so one option per ref is
  // labeled like "asana — Asana · dev+prod".
  const providersByRef = useMemo(() => {
    const byRef = new Map<string, CatalogueProvider[]>();
    for (const p of catalogue?.fetch.providers ?? []) {
      const rows = byRef.get(p.ref) ?? [];
      rows.push(p);
      byRef.set(p.ref, rows);
    }
    return byRef;
  }, [catalogue]);
  const providerOptions = useMemo(
    () =>
      [...providersByRef.entries()].map(([ref, rows]) => ({
        value: ref,
        label: `${ref} — ${rows[0]!.displayName} · ${[...new Set(rows.map((r) => r.env))]
          .sort()
          .join("+")}`,
      })),
    [providersByRef],
  );
  const providersConfigured = providerOptions.length > 0;
  /**
   * The credential select's three values (spec decision 28). With no providers
   * in the catalogue, the OAuth-provider option renders disabled with the
   * ask-an-administrator guidance — a deployment that has none configured can
   * still express the other two credential modes.
   */
  const credentialData = [
    { value: "none", label: "None" },
    { value: "secret", label: "Stored secret" },
    providersConfigured
      ? { value: "provider", label: "OAuth provider" }
      : {
          value: "provider",
          label: "OAuth provider — none configured on this deployment, ask an administrator",
          disabled: true,
        },
  ];

  if (manifest.isPending || !draft) {
    return (
      <Center py={60}>
        <Loader size="sm" />
      </Center>
    );
  }
  if (manifest.isError) {
    return (
      <Hint icon="alert" tone="bad">
        Couldn't load the manifest: {manifest.error.message}
      </Hint>
    );
  }

  const patch = (next: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...next } : d));
  const patchFetchOrigin = (i: number, next: Partial<OriginDraft>) =>
    setDraft((d) =>
      d
        ? { ...d, fetchOrigins: d.fetchOrigins.map((o, j) => (j === i ? { ...o, ...next } : o)) }
        : d,
    );
  // The 3-way select IS the exclusivity (spec decision 28): switching the mode
  // swaps the sibling control, and each mode's own value survives a round trip
  // through the others so a mis-click doesn't silently lose typing.
  const setCredential = (i: number, credential: CredentialMode) =>
    setDraft((d) =>
      d
        ? { ...d, fetchOrigins: d.fetchOrigins.map((o, j) => (j === i ? { ...o, credential } : o)) }
        : d,
    );
  const addFetchOrigin = () =>
    setDraft((d) =>
      d
        ? {
            ...d,
            fetchOrigins: [
              ...d.fetchOrigins,
              { origin: "", credential: "none", connection: "", provider: null, required: false },
            ],
          }
        : d,
    );
  const removeFetchOrigin = (i: number) =>
    setDraft((d) => (d ? { ...d, fetchOrigins: d.fetchOrigins.filter((_, j) => j !== i) } : d));

  // A spend cap is mandatory once any model is enabled (no app ships unbounded
  // by accident); a budget over baseline opens an approval request on save.
  const capRequired = draft.models.length > 0;
  const capMissing =
    capRequired && !(Number.isFinite(draft.dollarsPerDay) && (draft.dollarsPerDay ?? 0) > 0);
  const overBaseline =
    draft.dollarsPerDay !== undefined && draft.dollarsPerDay > BASELINE_DOLLARS_PER_DAY;
  // The same rule the server enforces, run here so a typo is a field error
  // rather than a 400 on save.
  const scopeInvalid =
    draft.offlineScope !== undefined && !isValidServiceWorkerScope(draft.offlineScope);
  // Prefixes (and every other grant string) validate against the SHARED rule
  // (review finding 8): the server's own predicate, not an ad-hoc string check
  // that drifts in both directions. ADR-0043 tightened the rule itself to
  // printable ASCII.
  const prefixError =
    "not a valid prefix — printable ASCII (letters, digits, punctuation, space), 1–256 characters, no leading/trailing space";
  const readPrefixInvalid = draft.sharedReadPrefixes.some((p) => !isValidDataKey(p));
  const writePrefixInvalid = draft.sharedWritePrefixes.some((p) => !isValidDataKey(p));
  const prefixInvalid = readPrefixInvalid || writePrefixInvalid;
  // A write-prefix grant requires its bound (ADR-0042 review finding 3): the
  // schema refuses `sharedWritePrefixes` without `writesPerDay`, so the editor
  // states the requirement instead of letting the save 400.
  const writeRequired = draft.sharedWritePrefixes.length > 0;
  const validCount = (n: number) => Number.isSafeInteger(n) && n > 0;
  const budgetMissing =
    draft.dataWritesPerDay === undefined ? writeRequired : !validCount(draft.dataWritesPerDay);
  const invalidFetchCap =
    draft.fetchRequestsPerDay !== undefined && !validCount(draft.fetchRequestsPerDay);

  /**
   * The server's binding rules, run here so a bad binding is a field error
   * rather than a 400 on save (the same posture as the offline-scope rule).
   * The destination check mirrors `validateProviderBindings` exactly: the
   * declared origin must be one of the provider's API destinations in EVERY
   * environment the ref is configured in — a manifest binding is env-agnostic,
   * it resolves in the caller's tier at call time. Skipped while the catalogue
   * has not loaded (or failed); the server re-checks either way.
   */
  const rowErrors = (o: OriginDraft): { origin?: string; secret?: string; provider?: string } => {
    if (o.origin.trim() === "") return {};
    if (o.credential === "secret" && o.connection.trim() === "") {
      return { secret: "name the stored secret, or set the credential back to None" };
    }
    if (o.credential === "provider") {
      if (o.provider === null) return { provider: "pick a provider for this origin" };
      if (catalogue !== null) {
        const rows = providersByRef.get(o.provider) ?? [];
        if (rows.length > 0) {
          try {
            const declared = new URL(o.origin.trim()).origin;
            if (rows.some((p) => !p.apiOrigins.includes(declared))) {
              const destinations = [...new Set(rows.flatMap((p) => p.apiOrigins))].join(", ");
              return {
                origin: `not one of provider "${o.provider}"'s permitted API destinations (${destinations})`,
              };
            }
          } catch {
            // Not a URL yet — the server's z.url() rejection covers it; no
            // local error until the destination rule can even compare.
          }
        }
      }
    }
    return {};
  };
  const bindingInvalid = draft.fetchOrigins.some((o) => Object.keys(rowErrors(o)).length > 0);

  return (
    <Stack gap={18}>
      <Group>
        <Text size="sm" c="dark.2">
          The §6.3 capability manifest the gateway enforces. Saved changes apply at the edge within
          ~1 min (registry projection). The platform holds vendor keys — your app never sees them.
        </Text>
      </Group>

      <Grid gap={18} className="az-stagger">
        <Grid.Col span={{ base: 12, md: 7 }}>
          <Stack gap={18}>
            <CapBlock
              icon="cpu"
              title="LLM inference"
              desc="Proxied through the gateway — the platform holds vendor keys; your app never sees them."
            >
              <ModelAllowlist
                models={draft.models}
                dollarsPerDay={draft.dollarsPerDay}
                onCapChange={(dollarsPerDay) => patch({ dollarsPerDay })}
                onModelsChange={(models) =>
                  patch({
                    models,
                    // A spend cap is required once any model is enabled; default
                    // it the moment the first model is picked, clear it when the
                    // last one is removed (so `fromDraft` drops the llm block).
                    dollarsPerDay:
                      models.length > 0
                        ? (draft.dollarsPerDay ?? DEFAULT_LLM_DOLLARS_PER_DAY)
                        : undefined,
                  })
                }
              />
              {capRequired && (
                <Box mt={14}>
                  {capMissing ? (
                    <Hint
                      icon="alert"
                      tone="warn"
                      action={
                        <Button
                          size="xs"
                          variant="default"
                          onClick={() => patch({ dollarsPerDay: DEFAULT_LLM_DOLLARS_PER_DAY })}
                        >
                          Set ${DEFAULT_LLM_DOLLARS_PER_DAY}/day
                        </Button>
                      }
                    >
                      A daily spend cap is required. Set one above before saving.
                    </Hint>
                  ) : overBaseline ? (
                    <Hint icon="shield" tone="warn">
                      {fmtUsd(draft.dollarsPerDay ?? 0)}/day is above the $
                      {BASELINE_DOLLARS_PER_DAY}
                      /day baseline — saving opens an admin-approval request.
                    </Hint>
                  ) : (
                    <Text size="xs" c="dark.2" lh={1.45}>
                      Enforced as a daily total plus a rolling-hour burst sub-cap. Budgets over $
                      {BASELINE_DOLLARS_PER_DAY}/day need admin approval.
                    </Text>
                  )}
                </Box>
              )}
            </CapBlock>

            <CapBlock
              icon="db"
              title="App data storage"
              desc="Three named scopes, not a symmetric KV — read and write are independent grants, so a contact harvester can be write-only from the browser."
            >
              <Stack gap={14}>
                <Switch
                  checked={draft.dataUser}
                  onChange={(e) => patch({ dataUser: e.currentTarget.checked })}
                  label="User-scoped store"
                  description="/_api/data/user/* — auto-partitioned per signed-in user (disabled for public apps)"
                />
                <TagsInput
                  label="Collections (append-only)"
                  description="POST /_api/data/collections/:name — the app appends; the owner drains here. No app-facing read."
                  placeholder="add collection — e.g. contacts"
                  value={draft.collections}
                  onChange={(collections) => patch({ collections })}
                  classNames={{ input: "az-mono" }}
                />
                <TagsInput
                  label="Shared keys — readable by every visitor"
                  description="GET /_api/data/shared/:key. Rare and dangerous: any visitor reads everything."
                  placeholder="add shared-read key"
                  value={draft.sharedRead}
                  onChange={(sharedRead) => patch({ sharedRead })}
                  classNames={{ input: "az-mono" }}
                />
                <TagsInput
                  label="Shared keys — writable by the app frontend"
                  description="PUT /_api/data/shared/:key. Usually empty — every visitor could mutate shared state."
                  placeholder="add shared-write key"
                  value={draft.sharedWrite}
                  onChange={(sharedWrite) => patch({ sharedWrite })}
                  classNames={{ input: "az-mono" }}
                />
                <TagsInput
                  label="Shared read prefixes — runtime-created keys"
                  description="Every key starting with one of these prefixes becomes shared-readable, and listable via GET /_api/data/shared?prefix=… — the app can create records at runtime without editing this manifest."
                  placeholder="add shared-read prefix — e.g. record:"
                  value={draft.sharedReadPrefixes}
                  onChange={(sharedReadPrefixes) => patch({ sharedReadPrefixes })}
                  classNames={{ input: "az-mono" }}
                  error={readPrefixInvalid ? prefixError : undefined}
                />
                <TagsInput
                  label="Shared write prefixes — runtime-created keys"
                  description="Every key starting with one of these prefixes becomes shared-writable (create via If-None-Match: *). Same warning as shared-write keys, unboundedly many of them."
                  placeholder="add shared-write prefix — e.g. record:"
                  value={draft.sharedWritePrefixes}
                  onChange={(sharedWritePrefixes) =>
                    patch({
                      sharedWritePrefixes,
                      dataWritesPerDay: sharedWritePrefixes.length
                        ? (draft.dataWritesPerDay ?? 10_000)
                        : draft.dataWritesPerDay,
                    })
                  }
                  classNames={{ input: "az-mono" }}
                  error={writePrefixInvalid ? prefixError : undefined}
                />
                {(draft.sharedRead.length > 0 || draft.sharedWrite.length > 0) && (
                  <ToneBadge tone="violet" icon="shield">
                    shared keys on a public app need admin approval (v1)
                  </ToneBadge>
                )}
                {(draft.sharedReadPrefixes.length > 0 || draft.sharedWritePrefixes.length > 0) && (
                  <ToneBadge tone="violet" icon="shield">
                    prefix grants cover unboundedly many keys — saving opens an admin-approval
                    request (ADR-0042)
                  </ToneBadge>
                )}
                {writeRequired && (
                  <Hint icon="shield" tone="warn">
                    Write prefixes allow the app to create shared rows at runtime, and shared rows
                    cannot be deleted yet — a daily write budget is required with the grant, so both
                    are approved together.
                  </Hint>
                )}
                {!writeRequired && (
                  <Switch
                    label="Limit daily writes"
                    description="Optional unless you grant shared write prefixes. Reads do not count."
                    checked={draft.dataWritesPerDay !== undefined}
                    onChange={(e) =>
                      patch({ dataWritesPerDay: e.currentTarget.checked ? 10_000 : undefined })
                    }
                  />
                )}
                {(writeRequired || draft.dataWritesPerDay !== undefined) && (
                  <NumberInput
                    allowDecimal={false}
                    label="Daily write budget (writesPerDay)"
                    description={`Caps user/collection/shared writes per day. Over ${BASELINE_WRITES_PER_DAY.toLocaleString()}/day opens an approval request.`}
                    value={draft.dataWritesPerDay || ""}
                    onChange={(v) =>
                      patch({
                        dataWritesPerDay: typeof v === "number" ? v : Number(v) || 0,
                      })
                    }
                    min={1}
                    step={1_000}
                    thousandSeparator=","
                    w={220}
                    size="xs"
                    classNames={{ input: "az-mono" }}
                    error={budgetMissing ? "Enter a positive whole number" : undefined}
                  />
                )}
                {draft.dataBytesPerDay !== undefined && (
                  <Hint icon="alert" tone="warn">
                    The gateway does not enforce the saved bytesPerDay limit.
                  </Hint>
                )}
              </Stack>
            </CapBlock>

            <CapBlock
              icon="key"
              title="MCP servers"
              desc="Platform-registered MCP servers exposed as governed REST endpoints. Any-MCP grants need admin approval."
            >
              <TagsInput
                label="Granted"
                placeholder="request MCP server"
                value={draft.mcp}
                onChange={(mcp) => patch({ mcp })}
                classNames={{ input: "az-mono" }}
              />
            </CapBlock>

            <CapBlock
              icon="globe"
              title="External origins"
              desc="connect-src CSP exceptions. Prefer the gateway fetch-proxy — it adds auditing, metering, and server-side secrets."
            >
              <TagsInput
                label="connect-src"
                description="Full origins, e.g. https://api.example.com"
                placeholder="request origin"
                value={draft.externalOrigins}
                onChange={(externalOrigins) => patch({ externalOrigins })}
                classNames={{ input: "az-mono" }}
              />
            </CapBlock>

            <CapBlock
              icon="globe"
              title="Fetch proxy"
              desc="Governed outbound HTTP through helix-egress — audited, metered, SSRF-controlled. Each origin is reached via /_api/fetch; bind a stored secret or an OAuth provider and the credential is injected server-side (the app never sees it)."
            >
              <Stack gap={10}>
                {draft.fetchOrigins.map((o, i) => {
                  const errors = rowErrors(o);
                  // The Reapproval-needed badge is computed from the manifest
                  // read alone (providerBindings on GET …/manifest) — no
                  // second request, and no connection-status discovery.
                  const staleBinding =
                    o.credential === "provider" && o.provider !== null
                      ? manifest.data?.providerBindings?.find(
                          (b) => b.origin === o.origin && b.ref === o.provider,
                        )
                      : o.credential === "secret"
                        ? manifest.data?.secretBindings?.find(
                            (b) => b.origin === o.origin && b.name === o.connection,
                          )
                        : undefined;
                  return (
                    <Stack key={i} gap={6}>
                      {manifest.data?.secretBindings?.some(
                        (b) => b.origin === o.origin && b.name === o.connection && b.serviceAccount,
                      ) && (
                        <Text size="xs" c="orange">
                          {SERVICE_ACCOUNT_WARNING}
                        </Text>
                      )}
                      <Group gap={8} align="flex-end" wrap="wrap">
                        <TextInput
                          label={i === 0 ? "Proxied origin" : undefined}
                          aria-label={i === 0 ? undefined : "Proxied origin"}
                          placeholder="https://api.example.com"
                          value={o.origin}
                          onChange={(e) => patchFetchOrigin(i, { origin: e.currentTarget.value })}
                          style={{ flex: "2 1 220px" }}
                          size="xs"
                          error={errors.origin}
                          classNames={{ input: "az-mono" }}
                        />
                        <Select
                          label={i === 0 ? "Credential" : undefined}
                          aria-label={i === 0 ? undefined : "Credential"}
                          data={credentialData}
                          value={o.credential}
                          onChange={(v) => setCredential(i, (v ?? "none") as CredentialMode)}
                          allowDeselect={false}
                          style={{ flex: "1 1 150px" }}
                          size="xs"
                        />
                        {o.credential === "secret" && (
                          <TextInput
                            label={i === 0 ? "Secret (optional)" : undefined}
                            aria-label={i === 0 ? undefined : "Secret (optional)"}
                            placeholder="connection name"
                            value={o.connection}
                            onChange={(e) =>
                              patchFetchOrigin(i, { connection: e.currentTarget.value })
                            }
                            style={{ flex: "1 1 160px" }}
                            size="xs"
                            error={errors.secret}
                            classNames={{ input: "az-mono" }}
                          />
                        )}
                        {o.credential === "provider" && (
                          <Box style={{ flex: "1 1 260px" }}>
                            <Select
                              label={i === 0 ? "OAuth provider" : undefined}
                              aria-label={i === 0 ? undefined : "OAuth provider"}
                              placeholder="pick a provider"
                              data={providerOptions}
                              value={o.provider}
                              onChange={(v) => patchFetchOrigin(i, { provider: v })}
                              size="xs"
                              error={errors.provider}
                            />
                            {o.provider !== null && (
                              <Switch
                                mt={6}
                                size="xs"
                                label="Required"
                                description="Dependency hint only — never blocks app loading, checks the connection, opens a popup, or retries."
                                checked={o.required}
                                onChange={(e) =>
                                  patchFetchOrigin(i, { required: e.currentTarget.checked })
                                }
                              />
                            )}
                          </Box>
                        )}
                        <Button
                          variant="subtle"
                          color="red"
                          size="compact-xs"
                          onClick={() => removeFetchOrigin(i)}
                          aria-label={`remove origin ${i + 1}`}
                        >
                          <Icon name="x" size={12} />
                        </Button>
                      </Group>
                      {staleBinding && !staleBinding.effective && (
                        <div>
                          <ToneBadge tone="warn" icon="alert">
                            {"missing" in staleBinding && staleBinding.missing
                              ? "Create the connection secret or grant it to this app"
                              : "pending" in staleBinding && staleBinding.pending
                                ? "Awaiting admin approval"
                                : "Reapproval needed — save the manifest to resubmit this binding"}
                          </ToneBadge>
                        </div>
                      )}
                    </Stack>
                  );
                })}
                <Group>
                  <Button
                    variant="default"
                    size="xs"
                    leftSection={<Icon name="plus" size={12} />}
                    onClick={addFetchOrigin}
                  >
                    Add proxied origin
                  </Button>
                </Group>
                {draft.fetchOrigins.some(
                  (o) => o.credential === "secret" && o.connection.trim() !== "",
                ) && (
                  <ToneBadge tone="violet" icon="shield">
                    secret-bound origins need admin approval
                  </ToneBadge>
                )}
                {draft.fetchOrigins.some(
                  (o) => o.credential === "provider" && o.provider !== null,
                ) && (
                  <ToneBadge tone="violet" icon="shield">
                    provider-bound origins need admin approval
                  </ToneBadge>
                )}
                <div>
                  <Switch
                    checked={draft.fetchRequestsPerDay !== undefined}
                    onChange={(e) =>
                      patch({ fetchRequestsPerDay: e.currentTarget.checked ? 10_000 : undefined })
                    }
                    label="Daily request cap"
                    description="Off = no per-day budget (every call is still metered)."
                  />
                  {draft.fetchRequestsPerDay !== undefined && (
                    <NumberInput
                      mt={10}
                      allowDecimal={false}
                      aria-label="Requests per day"
                      error={invalidFetchCap ? "Enter a positive whole number" : undefined}
                      value={draft.fetchRequestsPerDay || ""}
                      onChange={(v) =>
                        patch({ fetchRequestsPerDay: typeof v === "number" ? v : Number(v) || 0 })
                      }
                      min={1}
                      step={1_000}
                      thousandSeparator=","
                      w={180}
                      size="xs"
                      classNames={{ input: "az-mono" }}
                    />
                  )}
                </div>
              </Stack>
            </CapBlock>

            <JobsCard
              savedTypes={manifest.data.capabilities.jobs?.types ?? []}
              selectedTypes={draft.jobsTypes}
              onTypesChange={(jobsTypes) => patch({ jobsTypes })}
            />

            <CapBlock
              icon="bolt"
              title="Injected helpers"
              desc="Platform-injected JavaScript ships only on explicit opt-in — nothing is injected unbidden. Both are serve-time ergonomics, never a privilege grant, and they are independent: either can be granted alone."
            >
              <Stack gap={12}>
                <Switch
                  checked={draft.shimFetch}
                  onChange={(e) => patch({ shimFetch: e.currentTarget.checked })}
                  label="Rewrite fetch/XHR to the proxy"
                  description="The transparent shim — the app's fetch() and XMLHttpRequest calls (axios included) are rewritten to the proxied origins above. No app code change."
                />
                <Switch
                  checked={draft.shimConnect}
                  onChange={(e) => patch({ shimConnect: e.currentTarget.checked })}
                  label="Connect helper — window.helix.connect()"
                  description="Injects window.helix.connect(providerRef), which opens the platform consent popup on explicit user action. Apps that don't opt in keep the documented raw popup entry."
                />
              </Stack>
            </CapBlock>

            <CapBlock
              icon="download"
              title="Offline"
              desc="Serve a platform-owned service worker so the app cold-boots with no network. The app ships no worker code — declaring a scope is the whole adoption cost."
            >
              <Stack gap={12}>
                <Switch
                  checked={draft.offlineScope !== undefined}
                  onChange={(e) =>
                    patch({
                      offlineScope: e.currentTarget.checked ? DEFAULT_OFFLINE_SCOPE : undefined,
                    })
                  }
                  label="Offline cold boot"
                  description="The document and its static assets answer with no network. Everything else an offline app needs — durable state, caching large payloads, draining queued work — is ordinary app code and needs no grant."
                />
                {draft.offlineScope !== undefined && (
                  <>
                    <TextInput
                      label="Worker scope"
                      description="Path prefix the worker controls. Never the domain root, and never a reserved /_ namespace — a root-scoped worker could observe the sign-in handoff."
                      value={draft.offlineScope}
                      onChange={(e) => patch({ offlineScope: e.currentTarget.value })}
                      placeholder={DEFAULT_OFFLINE_SCOPE}
                      w={260}
                      size="xs"
                      classNames={{ input: "az-mono" }}
                      error={
                        isValidServiceWorkerScope(draft.offlineScope)
                          ? undefined
                          : "Needs a leading and trailing slash, e.g. /app/"
                      }
                    />
                    <Hint icon="shield" tone="info">
                      The app must be served from <code>{draft.offlineScope}</code> — its bundle has
                      to contain that directory, since a URL path maps directly onto a stored file.
                    </Hint>
                    <ToneBadge tone="violet" icon="shield">
                      offline needs admin approval
                    </ToneBadge>
                  </>
                )}
              </Stack>
            </CapBlock>

            <SecretsCard app={app} />
          </Stack>
        </Grid.Col>

        <Grid.Col span={{ base: 12, md: 5 }}>
          <Box style={{ position: "sticky", top: 0 }}>
            <Eyebrow mb={10}>manifest.yaml</Eyebrow>
            <Code block style={{ fontSize: 12, lineHeight: 1.7, padding: "16px 18px" }}>
              {renderYaml(app, draft)}
            </Code>
            <Box mt={14}>
              <Hint icon="shield" tone="info">
                Above-baseline grants (arbitrary MCP servers, external origins, large LLM budgets)
                pause for admin approval. Baseline edits apply immediately on save; elevated ones
                open a request.
              </Hint>
            </Box>
            {setManifest.data?.pending && (
              <Box mt={10}>
                <Hint icon="shield" tone="violet">
                  Baseline changes applied. The elevated grants are now awaiting admin approval.
                </Hint>
              </Box>
            )}
            {!authenticated ? (
              <Button
                fullWidth
                mt={14}
                variant="default"
                onClick={login}
                disabled={!loginAvailable}
                leftSection={<Icon name="user" size={14} />}
              >
                Sign in to edit the manifest
              </Button>
            ) : (
              <Button
                fullWidth
                mt={14}
                disabled={
                  (!dirty && !needsApproval) ||
                  capMissing ||
                  scopeInvalid ||
                  prefixInvalid ||
                  invalidFetchCap ||
                  budgetMissing ||
                  bindingInvalid
                }
                loading={setManifest.isPending}
                leftSection={<Icon name="check" size={14} />}
                onClick={() =>
                  setManifest.mutate({
                    slug: app.slug,
                    capabilities:
                      !dirty && manifest.data ? manifest.data.capabilities : fromDraft(draft),
                  })
                }
              >
                {capMissing
                  ? "Set a spend cap to save"
                  : scopeInvalid
                    ? "Fix the worker scope to save"
                    : prefixInvalid
                      ? "Fix the invalid prefix to save"
                      : budgetMissing
                        ? "Set a write budget to save"
                        : bindingInvalid
                          ? "Fix the origin binding to save"
                          : dirty || needsApproval
                            ? "Save manifest"
                            : "Saved"}
              </Button>
            )}
            {setManifest.isError && (
              <Text size="xs" c="red" mt={8}>
                {setManifest.error.message}
              </Text>
            )}
          </Box>
        </Grid.Col>
      </Grid>
    </Stack>
  );
}
