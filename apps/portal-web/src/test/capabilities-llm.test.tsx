import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  APPROVAL_BASELINES,
  BASELINE_DOLLARS_PER_DAY,
  CURATED_LLM_MODELS,
  ELEVATION_TRIGGERS,
  type App,
  type AppManifest,
  type Capabilities,
  type CapabilityCatalogue,
} from "@azx-pbc/shared";
import { renderWithProviders } from "./render";
import { CapabilitiesTab } from "../pages/tabs/CapabilitiesTab";
import { AuthProvider } from "../auth/AuthProvider";
import { clearToken, setToken } from "../auth/tokenStore";

const SLUG = "demo";

function makeApp(): App {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    slug: SLUG,
    displayName: "Demo",
    visibility: { mode: "internal" },
    currentVersionId: null,
    archivedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function manifest(capabilities: Partial<Capabilities>): AppManifest {
  return {
    app: SLUG,
    visibility: { mode: "internal" },
    capabilities: { mcp: [], externalOrigins: [], ...capabilities },
  };
}

/**
 * A catalogue body valid against `CapabilityCatalogueSchema` (the SPA parses
 * the response), with the servable model list — the field under test — as the
 * one knob. Defaults to the full curated set, the shape of a first-party
 * deployment with both families seeded.
 */
function catalogueBody(servable: readonly string[] = CURATED_LLM_MODELS): CapabilityCatalogue {
  return {
    visibility: { modes: ["internal"] },
    llm: { models: [...servable], baselineDollarsPerDay: APPROVAL_BASELINES.dollarsPerDay },
    data: {
      provisioned: true,
      baselineWritesPerDay: APPROVAL_BASELINES.writesPerDay,
      baselineBytesPerDay: APPROVAL_BASELINES.bytesPerDay,
    },
    fetch: {
      externalOriginsPermitted: true,
      connections: [],
      providers: [],
      baselineRequestsPerDay: APPROVAL_BASELINES.fetchRequestsPerDay,
    },
    mcp: { enforced: false },
    offline: {
      available: true,
      scopeRule: "must not be the domain root or a /_… reserved path",
    },
    deploy: { maxFileMb: 50, maxBundleMb: 250 },
    approval: { baselines: APPROVAL_BASELINES, elevationTriggers: [...ELEVATION_TRIGGERS] },
  };
}

/**
 * Serve the manifest GET, an empty secrets list for the SecretsCard, and the
 * capability catalogue (ADR-0036) the model picker now renders from; auth
 * config + /me pend forever, irrelevant here. `retry: false` keeps it quiet.
 */
function stubFetch(m: AppManifest, opts: { servable?: readonly string[] } = {}): void {
  const catalogue = catalogueBody(opts.servable);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (typeof url === "string" && url.endsWith("/manifest")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => m });
      }
      if (typeof url === "string" && url.endsWith("/secrets")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => [] });
      }
      if (typeof url === "string" && url.endsWith("/api/v1/capabilities")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => catalogue });
      }
      return new Promise(() => {});
    }),
  );
}

function render() {
  // The catalogue query is bearer-gated (`enabled: authenticated`), so every
  // scenario here is a signed-in owner's.
  setToken("test-token");
  return renderWithProviders(
    <AuthProvider>
      <CapabilitiesTab app={makeApp()} />
    </AuthProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearToken();
});

describe("CapabilitiesTab — optional budgets", () => {
  it("offers a write cap without a prefix and keeps fetch optional", async () => {
    stubFetch(manifest({}));
    render();
    const toggle = await screen.findByRole("switch", { name: /Limit daily writes/ });
    expect(toggle).toHaveProperty("checked", false);
    await userEvent.click(toggle);
    expect(await screen.findByLabelText(/Daily write budget/)).toHaveProperty("value", "10,000");
    expect(screen.getByRole("switch", { name: /Daily request cap/ })).toHaveProperty(
      "checked",
      false,
    );
  });
});

describe("CapabilitiesTab — LLM access", () => {
  it("renders the advertised catalogue as checkbox rows", async () => {
    stubFetch(manifest({}));
    render();
    // Every advertised model shows up with a toggle (the stub advertises the
    // full curated set, so this also proves catalogue order reaches the table).
    for (const id of CURATED_LLM_MODELS) {
      expect(await screen.findByRole("checkbox", { name: id })).toBeDefined();
    }
    // ...and at least one catalogue rate is visible.
    expect(screen.getAllByText("$1").length).toBeGreaterThan(0); // haiku input rate
  });

  it("offers only the models this deployment advertises", async () => {
    // A deployment that withholds most of the catalog (ADR-0047): the picker
    // lists exactly the servable set, not the bundle's build-time catalog.
    stubFetch(manifest({}), { servable: ["claude-opus-4-8", "claude-haiku-4-5"] });
    render();
    expect(await screen.findByRole("checkbox", { name: "claude-opus-4-8" })).toBeDefined();
    expect(screen.getByRole("checkbox", { name: "claude-haiku-4-5" })).toBeDefined();
    // Catalogued but withheld: never offered as a checkbox.
    expect(screen.queryByRole("checkbox", { name: "gpt-5-mini" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "claude-fable-5" })).toBeNull();
  });

  it("flags a granted-but-withheld model rather than hiding it", async () => {
    // The grant predates (or bypasses) the operator's restriction: the row must
    // stay visible and removable, or the saved state would be invisible.
    stubFetch(manifest({ llm: { models: ["claude-fable-5"], dollarsPerDay: 10 } }), {
      servable: ["claude-opus-4-8"],
    });
    render();
    const box = (await screen.findByRole("checkbox", {
      name: "claude-fable-5",
    })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(await screen.findByText(/withheld on this deployment/)).toBeDefined();
    // Unchecking drops it from the grant (the ordinary removal path) — the row
    // leaves the table once the draft no longer holds the model.
    await userEvent.click(box);
    await waitFor(() => expect(screen.queryByText(/withheld on this deployment/)).toBeNull());
  });

  it("defaults the spend cap to $10 when the first model is enabled", async () => {
    stubFetch(manifest({}));
    setToken("test-token");
    render();
    const user = userEvent.setup();

    // The cap input is present but disabled until a model is enabled.
    const cap = (await screen.findByPlaceholderText("10")) as HTMLInputElement;
    expect(cap.disabled).toBe(true);

    await user.click(await screen.findByRole("checkbox", { name: "claude-opus-4-8" }));
    await waitFor(() => expect(cap.value).toMatch(/10/));
    expect(cap.disabled).toBe(false);
  });

  it("shows the default on legacy grants and blocks clearing it", async () => {
    stubFetch(manifest({ llm: { models: ["claude-opus-4-8"] } }));
    setToken("test-token");
    render();

    const cap = await screen.findByPlaceholderText("10");
    expect(cap).toHaveProperty("value", "$10");
    await userEvent.clear(cap);
    expect(await screen.findByText(/A daily spend cap is required/)).toBeDefined();
    expect(screen.getByRole("button", { name: /Set a spend cap to save/ })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("shows the approval warning only above the baseline", async () => {
    // At the baseline: cap reflected in the header input, no approval warning.
    stubFetch(
      manifest({ llm: { models: ["claude-opus-4-8"], dollarsPerDay: BASELINE_DOLLARS_PER_DAY } }),
    );
    const atBaseline = render();
    expect(((await atBaseline.findByPlaceholderText("10")) as HTMLInputElement).value).toMatch(
      new RegExp(String(BASELINE_DOLLARS_PER_DAY)),
    );
    expect(atBaseline.queryByText(/saving opens an admin-approval request/)).toBeNull();
    atBaseline.unmount();
    vi.unstubAllGlobals();

    // One dollar over: the warning appears, referencing the shared constant.
    stubFetch(
      manifest({
        llm: { models: ["claude-opus-4-8"], dollarsPerDay: BASELINE_DOLLARS_PER_DAY + 1 },
      }),
    );
    render();
    expect(
      await screen.findByText(new RegExp(`above the \\$${BASELINE_DOLLARS_PER_DAY}/day baseline`)),
    ).toBeDefined();
    expect(screen.getByText(/saving opens an admin-approval request/)).toBeDefined();
  });

  it("flags an off-catalogue custom model as needing approval", async () => {
    stubFetch(manifest({ llm: { models: ["my-private-model"], dollarsPerDay: 10 } }));
    render();
    expect(await screen.findByRole("checkbox", { name: "my-private-model" })).toBeDefined();
    expect(await screen.findByText(/custom — unpriced/)).toBeDefined();
    expect(screen.getByText(/needs admin approval/)).toBeDefined();
  });
});

describe("CapabilitiesTab — a save that conflicts", () => {
  /**
   * Serve the manifest, then answer the PUT with a 409 and serve a *different*
   * manifest afterwards — the shape of a lost race, where the stored value has
   * moved by definition.
   */
  function stubConflictingSave(before: AppManifest, after: AppManifest) {
    let saved = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: { method?: string }) => {
        if (typeof url === "string" && url.endsWith("/manifest") && init?.method === "PUT") {
          saved = true;
          return Promise.resolve({
            ok: false,
            status: 409,
            json: async () => ({
              error: {
                code: "conflict",
                message:
                  "this app's policy changed while you were editing it — reload and try again",
              },
            }),
          });
        }
        if (typeof url === "string" && url.endsWith("/manifest")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => (saved ? after : before),
          });
        }
        if (typeof url === "string" && url.endsWith("/secrets")) {
          return Promise.resolve({ ok: true, status: 200, json: async () => [] });
        }
        if (typeof url === "string" && url.endsWith("/api/v1/capabilities")) {
          return Promise.resolve({ ok: true, status: 200, json: async () => catalogueBody() });
        }
        return new Promise(() => {});
      }),
    );
  }

  it("keeps the owner's edits on the screen instead of resetting them", async () => {
    // The draft is reseeded whenever the fetched capabilities change reference, so
    // a mutation that invalidates the manifest query on *error* would reset this
    // form to the other writer's value — wiping the edits at the exact moment the
    // message says "try again", with nowhere left to try them from.
    stubConflictingSave(
      manifest({ llm: { models: [], dollarsPerDay: 10 } }),
      manifest({ llm: { models: ["claude-haiku-4-5"], dollarsPerDay: 10 } }),
    );
    setToken("test-token");
    render();

    const model = "claude-opus-4-8";
    await userEvent.click(await screen.findByRole("checkbox", { name: model }));
    await userEvent.click(screen.getByRole("button", { name: /Save manifest/ }));

    await waitFor(() => {
      expect(screen.getByText(/policy changed while you were editing it/)).toBeDefined();
    });
    // Still checked, and still savable — the edit survived the conflict.
    expect((screen.getByRole("checkbox", { name: model }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("button", { name: /Save manifest/ })).toHaveProperty("disabled", false);
  });
});
