// Read independently in each process from operator-supplied deployment config.
export function llmDestinations(env: NodeJS.ProcessEnv) {
  return {
    anthropic: {
      endpoint: env.EDGE_LLM_ENDPOINT ?? "https://api.anthropic.com",
      connection: env.EDGE_LLM_ANTHROPIC_CONNECTION ?? "anthropic",
    },
    openai: {
      endpoint: env.EDGE_LLM_OPENAI_ENDPOINT ?? "https://api.openai.com",
      connection: env.EDGE_LLM_OPENAI_CONNECTION ?? "openai",
    },
  };
}
