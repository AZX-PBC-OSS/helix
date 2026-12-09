import { constants } from "node:os";
import { types } from "node:util";
import type { FastifyServerOptions } from "fastify";
import { loggerOption } from "@azx-pbc/shared/logging";
import { traceContextMixin } from "@azx-pbc/telemetry/correlation";

const ERROR_TYPES = new Set([
  "Error",
  "TypeError",
  "SyntaxError",
  "RangeError",
  "ReferenceError",
  "AggregateError",
  "DatabaseError",
  "KeyVaultError",
  "TokenError",
  "DeadlineError",
  "BodyTooLargeError",
  "RecipeDriftError",
  "SsrfBlockedError",
  "ServiceOAuthError",
]);

// These codes identify platform failures. Arbitrary short strings from a
// vendor can also look like identifiers, so a length limit alone is unsafe.
const ERROR_CODES = new Set([
  ...Object.keys(constants.errno),
  "Forbidden",
  "ForbiddenByRbac",
  "ForbiddenByFirewall",
  "SecretDisabled",
  "SecretNotFound",
  "ERR_STREAM_PREMATURE_CLOSE",
  "28P01", // PostgreSQL invalid password
  "42501", // insufficient privilege
  "57P01", // administrative shutdown
  "FST_ERR_REP_INVALID_PAYLOAD_TYPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function safeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && ERROR_CODES.has(value) ? value : undefined;
}

// Keep only source locations in credential-handling code. Function names,
// eval sites, arbitrary filenames and URL queries can contain input data.
const SOURCE_LOCATION =
  /\/((?:apps\/egress\/src\/(?:app|proxy|exchange|exchangeTransport|hmac|delegated|managedIdentity|renewal|secrets|server|serviceOAuth|serviceOAuthTransport)|packages\/secret-store\/src\/(?:keyvault|token))\.[jt]s:\d{1,7}:\d{1,6})\)?$/;

function serializeError(err: unknown) {
  try {
    if (!(err instanceof Error)) return { type: "Unknown" };
    const constructorName: unknown = Object.getPrototypeOf(err)?.constructor?.name;
    const type =
      typeof constructorName === "string" && ERROR_TYPES.has(constructorName)
        ? constructorName
        : "Error";
    const code = safeErrorCode(Object.getOwnPropertyDescriptor(err, "code")?.value);
    const frames: string[] = [];
    const header = Error.prototype.toString.call(err) + "\n";
    const stack = err.stack;
    if (typeof stack === "string" && stack.startsWith(header)) {
      // Skip the entire message, including embedded newlines, before reading frames.
      for (const line of stack.slice(header.length, header.length + 8192).split("\n", 20)) {
        if (!line.startsWith("    at ")) continue;
        const match = SOURCE_LOCATION.exec(line);
        if (match) frames.push(match[1]!);
        if (frames.length === 3) break;
      }
    }
    return {
      type,
      ...(code ? { code } : {}),
      ...(frames.length ? { frames } : {}),
    };
  } catch {
    // Error subclasses can override stack or name with a throwing getter.
    return { type: "Unknown" };
  }
}

export function egressLogger(
  override?: FastifyServerOptions["logger"],
): FastifyServerOptions["logger"] {
  if (override === false) return false;
  const shared = loggerOption(override ? "production" : undefined, {
    prefix: "EGRESS",
    mixin: traceContextMixin,
    serializers: { err: serializeError, vaultCode: safeErrorCode },
  });
  if (!shared) return false;
  const options = typeof override === "object" ? override : {};
  return {
    ...shared,
    ...options,
    serializers: { ...options.serializers, ...shared.serializers },
    hooks: {
      logMethod(args, method) {
        const [fields, message] = args;
        // Pino uses err.message as msg for a bare error or a missing message.
        // Fastify also passes the raw message explicitly on some failure paths.
        if (fields instanceof Error) return method.call(this, { err: fields }, "egress error");
        if (fields && typeof fields === "object" && "err" in fields) {
          const err = fields.err;
          const descriptor =
            err && typeof err === "object" && !types.isProxy(err)
              ? Object.getOwnPropertyDescriptor(err, "message")
              : undefined;
          if (
            typeof message !== "string" ||
            args.length > 2 ||
            !descriptor ||
            !("value" in descriptor) ||
            message === descriptor.value
          )
            return method.call(this, fields, "egress error");
        }
        return method.apply(this, args);
      },
    },
  };
}
