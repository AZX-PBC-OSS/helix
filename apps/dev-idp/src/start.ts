import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { buildProvider, type DevIdpOptions } from "./provider.js";
import { handleInteraction } from "./interactions.js";

export interface StartDevIdpOptions extends DevIdpOptions {
  /** 0 (default) binds an ephemeral port — parallel test files never collide. */
  port?: number;
  /** Issuer host for the URL; the port is always the bound one. */
  host?: string;
}

export interface RunningDevIdp {
  issuer: string;
  port: number;
  /**
   * Test knob: when enabled, interaction documents carry
   * `Cross-Origin-Opener-Policy: same-origin`, modeling an IdP document that
   * severs `window.opener` before the browser reaches the vendor.
   */
  setInteractionCoop(enabled: boolean): void;
  close(): Promise<void>;
}

/**
 * Bind first, then construct the provider with the real bound port — the
 * issuer string is plain construction-time metadata, so this is what lets
 * integration tests run an in-process IdP on port 0.
 */
export async function startDevIdp(opts: StartDevIdpOptions = {}): Promise<RunningDevIdp> {
  const host = opts.host ?? "localhost";

  // Reserve the port with a placeholder listener, then swap the handler in.
  const server: Server = createServer();
  server.listen(opts.port ?? 0, "0.0.0.0");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const issuer = `http://${host}:${port}`;
  const authority = new URL(issuer).host;

  const provider = buildProvider(issuer, opts);
  const oidcCallback = provider.callback();
  let interactionCoop = false;

  server.on("request", (req, res) => {
    // oidc-provider builds URLs from Koa's request host. Compare the complete
    // header before URL parsing can interpret a delimiter as part of the URL.
    const hosts = req.headersDistinct.host;
    if (hosts?.length !== 1 || hosts[0]?.toLowerCase() !== authority) {
      res.writeHead(400).end();
      return;
    }

    const url = new URL(req.url ?? "/", issuer);
    void (async () => {
      if (!(await handleInteraction(provider, req, res, url, { coop: interactionCoop }))) {
        await oidcCallback(req, res);
      }
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain" });
      }
      res.end("dev-idp error");
      console.error("[dev-idp]", err);
    });
  });

  return {
    issuer,
    port,
    setInteractionCoop: (enabled: boolean) => {
      interactionCoop = enabled;
    },
    close: async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}
