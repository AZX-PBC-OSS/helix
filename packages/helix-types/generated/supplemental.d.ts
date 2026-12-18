export type paths = Record<string, never>;
export type webhooks = Record<string, never>;
export interface components {
  schemas: {
    ManifestUpdate: {
      /** @description The llm block requires a positive daily USD cap. Shared write prefixes require a daily write cap. */
      capabilities: {
        llm?: {
          /** @default [] */
          models?: string[];
          dollarsPerDay: number;
        };
        data?: {
          /** @default false */
          user?: boolean;
          /** @default [] */
          collections?: string[];
          /** @default [] */
          sharedRead?: string[];
          /** @default [] */
          sharedWrite?: string[];
          /** @default [] */
          sharedReadPrefixes?: string[];
          /** @default [] */
          sharedWritePrefixes?: string[];
          writesPerDay?: number;
          bytesPerDay?: number;
        };
        /** @default [] */
        mcp?: string[];
        /** @default [] */
        externalOrigins?: string[];
        fetch?: {
          /** @default false */
          shim?: boolean;
          /** @default [] */
          origins?: {
            /** Format: uri */
            origin: string;
            connection?: string;
            provider?: string;
            required?: boolean;
          }[];
          requestsPerDay?: number;
        };
        offline?: {
          scope: string;
        };
        shim?: {
          /** @default false */
          fetch?: boolean;
          /** @default false */
          connect?: boolean;
        };
        jobs?: unknown;
      } & {
        data?: unknown;
      };
      reason?: string;
    };
    AppManifest: {
      app: string;
      visibility:
        | {
            /** @constant */
            mode: "internal";
          }
        | {
            /** @constant */
            mode: "group";
            groupIds: string[];
          }
        | {
            /** @constant */
            mode: "password";
          }
        | {
            /** @constant */
            mode: "public";
          };
      /**
       * @default {
       *       "mcp": [],
       *       "externalOrigins": []
       *     }
       */
      capabilities: {
        llm?: {
          /** @default [] */
          models: string[];
          dollarsPerDay?: number;
        };
        data?: {
          /** @default false */
          user: boolean;
          /** @default [] */
          collections: string[];
          /** @default [] */
          sharedRead: string[];
          /** @default [] */
          sharedWrite: string[];
          /** @default [] */
          sharedReadPrefixes: string[];
          /** @default [] */
          sharedWritePrefixes: string[];
          writesPerDay?: number;
          bytesPerDay?: number;
        };
        /** @default [] */
        mcp: string[];
        /** @default [] */
        externalOrigins: string[];
        fetch?: {
          /** @default false */
          shim: boolean;
          /** @default [] */
          origins: {
            /** Format: uri */
            origin: string;
            connection?: string;
            provider?: string;
            required?: boolean;
          }[];
          requestsPerDay?: number;
        };
        offline?: {
          scope: string;
        };
        shim?: {
          /** @default false */
          fetch: boolean;
          /** @default false */
          connect: boolean;
        };
        jobs?: {
          types: string[];
        };
      };
      secretBindings?: {
        origin: string;
        name: string;
        effective: boolean;
        missing?: boolean;
        /** Format: uuid */
        pending?: string;
        serviceAccount?: boolean;
      }[];
      providerBindings?: {
        origin: string;
        ref: string;
        effective: boolean;
      }[];
    };
    ConnectResult: {
      /** @enum {string} */
      outcome:
        | "connected"
        | "already_connected"
        | "denied"
        | "cancelled"
        | "timeout"
        | "blocked"
        | "signin_required"
        | "error";
      provider: string;
      attempt?: string;
      /** @enum {string} */
      reason?:
        | "conflict"
        | "provider_unavailable"
        | "provider_misconfigured"
        | "provider_incompatible"
        | "service_unavailable";
    };
  };
  responses: never;
  parameters: never;
  requestBodies: never;
  headers: never;
  pathItems: never;
}
export type $defs = Record<string, never>;
export type operations = Record<string, never>;
