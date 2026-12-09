import { describe, expect, it } from "vitest";
import { APP_CSP, buildAppCsp } from "./csp.js";

function parse(csp: string): Map<string, string> {
  return new Map(
    csp.split("; ").map((d) => {
      const space = d.indexOf(" ");
      return space === -1 ? [d, ""] : [d.slice(0, space), d.slice(space + 1)];
    }),
  );
}

const directives = parse(APP_CSP);

// The strict directives ARE the containment (architecture §4.4). If one of
// these assertions fails, a diff loosened the data-flow boundary — that is a
// security review, not a test update.
describe("APP_CSP strict data-flow directives", () => {
  it("pins connect-src to 'self' exactly", () => {
    expect(directives.get("connect-src")).toBe("'self'");
  });

  it("pins form-action to 'self' exactly (cross-app CSRF, §4.2)", () => {
    expect(directives.get("form-action")).toBe("'self'");
  });

  it("pins frame-ancestors to 'none' exactly", () => {
    expect(directives.get("frame-ancestors")).toBe("'none'");
  });

  it("pins base-uri to 'self' exactly", () => {
    expect(directives.get("base-uri")).toBe("'self'");
  });
});

describe("APP_CSP relaxed code-provenance directives", () => {
  it("pins the script execution modes and all five script CDNs", () => {
    expect(directives.get("script-src")?.split(" ")).toEqual([
      "'self'",
      "'unsafe-inline'",
      "'unsafe-eval'",
      "'wasm-unsafe-eval'",
      "https://cdnjs.cloudflare.com",
      "https://cdn.jsdelivr.net",
      "https://unpkg.com",
      "https://esm.sh",
      "https://cdn.tailwindcss.com",
    ]);
  });

  it("keeps img-src open (honest trade-off, §4.4)", () => {
    expect(directives.get("img-src")).toBe("https: data: blob:");
  });
});

describe("buildAppCsp — per-app external origins (§6.2)", () => {
  it("widens connect-src and img-src with approved origins", () => {
    const d = parse(buildAppCsp(["https://api.foo.com", "https://b.example.com"]));
    expect(d.get("connect-src")).toBe("'self' https://api.foo.com https://b.example.com");
    expect(d.get("img-src")).toBe("https: data: blob: https://api.foo.com https://b.example.com");
  });

  it("restricts only img-src and includes each valid approved origin once", () => {
    const origins = [
      "https://images.example.com:8443/a",
      "https://images.example.com:8443/b",
      "https://*.example.com",
    ];
    const restricted = parse(buildAppCsp(origins, true));
    const expected = parse(buildAppCsp(origins));
    expected.set("img-src", "'self' data: blob: https://images.example.com:8443");
    expect(restricted).toEqual(expected);
    expect(parse(buildAppCsp([], true)).get("img-src")).toBe("'self' data: blob:");
  });

  it("normalizes a URL with a path down to its origin and dedupes", () => {
    const d = parse(buildAppCsp(["https://api.foo.com/v1", "https://api.foo.com/v2"]));
    expect(d.get("connect-src")).toBe("'self' https://api.foo.com");
  });

  it("drops invalid origins (fail-closed — never widen on garbage)", () => {
    const d = parse(
      buildAppCsp([
        "not a url",
        "",
        "https://[::1]",
        "http://169.254.169.254",
        "https://*.example.com",
      ]),
    );
    expect(d.get("img-src")).toBe(directives.get("img-src"));
    expect(d.get("connect-src")).toBe("'self'");
  });

  it("with no origins equals the strict baseline", () => {
    const d = parse(buildAppCsp());
    expect(d.get("connect-src")).toBe("'self'");
    expect(d.get("img-src")).toBe("https: data: blob:");
  });

  it("always points report-uri at the same-origin sink", () => {
    expect(parse(buildAppCsp()).get("report-uri")).toBe("/_csp-report");
    expect(parse(buildAppCsp(["https://api.foo.com"])).get("report-uri")).toBe("/_csp-report");
  });
});
