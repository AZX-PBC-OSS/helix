import { ApiOriginSchema } from "./providers.js";

// Read independently in each process from operator-supplied deployment config.
export function llmDestinations(env: NodeJS.ProcessEnv, allowHttp = env.NODE_ENV !== "production") {
  function origin(variable: string, fallback: string) {
    const parsed = ApiOriginSchema.safeParse(env[variable] ?? fallback);
    if (!parsed.success || (!allowHttp && !parsed.data.startsWith("https://"))) {
      throw new Error(`${variable} must be a bare ${allowHttp ? "HTTP(S)" : "HTTPS"} origin`);
    }
    return parsed.data;
  }
  return {
    anthropic: {
      endpoint: origin("EDGE_LLM_ENDPOINT", "https://api.anthropic.com"),
      connection: env.EDGE_LLM_ANTHROPIC_CONNECTION ?? "anthropic",
    },
    openai: {
      endpoint: origin("EDGE_LLM_OPENAI_ENDPOINT", "https://api.openai.com"),
      connection: env.EDGE_LLM_OPENAI_CONNECTION ?? "openai",
    },
  };
}
