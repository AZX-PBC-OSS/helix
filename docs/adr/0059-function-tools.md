# ADR-0059 — Client function tools on both LLM APIs

## Status

Accepted. Amends [ADR-0033](0033-openai-compatible-gateway-surface.md) §3.

## Decision

Allow apps to declare functions and return their results on both LLM routes.
Execution remains in the client. Each generation passes through the existing
model grant, spend checks and usage ledger. Helix grants no extra permissions
and never dispatches a function from model output.

Use a shared call ID, function name and JSON argument string. Preserve fragments
by call index so the streaming path retains only identities. Gather argument
strings for buffered replies. Validate complete object arguments and matching
results on replay. An assistant can include text alongside multiple calls.
Anthropic content block indexes include text, so translate them to consecutive
function indexes and group parallel results in one user message.

Keep the existing signed egress transport and SSE parsers. The AI SDK provider
interface would require adapting transport, stream events and usage accounting
to a third contract. The two protocol translators need no runtime dependencies.

## Consequences

In live Chat Completions tests Luna and Terra refused functions with default
reasoning. Send `reasoning_effort: "none"` for function conversations on these
models. Other models retain their defaults. The upstream validates model-specific
combinations of strict schemas, tool choice and structured output.

Replay sanitized vendor events in tests. Capture sessions manually outside
the suite with synthetic inputs and remove identifiers before adding fixtures.
