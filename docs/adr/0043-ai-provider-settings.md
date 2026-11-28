# ADR-0043: The AI provider is an organisation setting, with any model

Status: accepted, 2026-11-28

## Context

Failure diagnosis (ADR-0036) and the vision commands (ADR-0041) could only call Claude, with one key
in the Hub's environment for every organisation. The plugin's dashboard has an AI page that picks
Gemini, OpenAI, Anthropic or Ollama; its keys stay in the server's environment.

**Decided with the user, 2026-11-28:**

- the key can be typed on the dashboard and is stored in Postgres, encrypted;
- the providers are Anthropic, OpenAI and anything with its chat API, Gemini and Ollama.

## Decision

### What is saved

`ai_settings`, one row per organisation: provider, model, base URL, `api_key_enc`, the key's last
four characters, whether failed sessions are explained (`diagnosis`) and whether the vision
commands may send screenshots (`send_screenshots`, off by default). No row means the Hub's
environment decides: `XENON_AI_PROVIDER` (`anthropic`, `openai`, `gemini`, `ollama`), the
provider's key variable, `XENON_AI_MODEL`, `XENON_AI_BASE_URL`, `XENON_AI_SCREENSHOTS=send`. A key
exported for something else turns nothing on.

An organisation that saved a provider but no key uses the operator's key for the same provider
only, never another provider's.

### The key

- **Encrypted** with AES-256-GCM, a key derived from `XENON_SECRETS_KEY` (32 characters or more,
  comma-separated to rotate: the first encrypts, all decrypt) and the organisation id as
  associated data, so a copied row does not decrypt elsewhere. Unset, the Hub refuses to store one
  (409 `secrets_unavailable`) rather than keep it in the clear.
- **Never read back.** The page and the API show that a key is set and its last four characters.
  It is not in the audit record (`ai_settings.update` says set, unchanged or removed), a log, a
  URL (Gemini's goes in a header) or an error message.
- **Bound to where it was saved.** Changing the provider or the address drops the stored key
  unless a new one comes with the change, and the connection test sends the stored key only to
  the provider and address it was saved for. Otherwise an admin could aim a stored key at a
  server of their own.

### Calling a provider

`ai/providers.ts`: one call (system prompt, text, optionally one PNG; text out). Anthropic uses its
SDK. OpenAI-style, Gemini and Ollama are plain HTTPS through `ai/http.ts`, which has the webhook
guard's rules (ADR-0028): the address connected to is the address checked, no redirects, no
proxy, one deadline, a capped answer.

**Private addresses** (an Ollama on the LAN) are refused unless the operator sets
`XENON_AI_ALLOW_PRIVATE=1`; cloud metadata and link-local addresses are never reachable. An
organisation admin must not be able to make the Hub probe its own network and read the answer
back as an "analysis". The environment's own provider may name the operator's machine.

Anthropic and Gemini always use their own address. OpenAI-style and Ollama take one.

### The dashboard

AI settings (`ai:manage`, org admins): provider, model, address, key, the two switches, Test
connection (what is on the page, saved or not) and "Use the Hub's setting". Routes at
`/xenon/api/v1/ai/settings` (GET, PUT, DELETE) and `/settings/test`.

## Consequences

- One diagnosis breaker per provider and model, not per Hub.
- The vision audit record names the provider that was actually called.
- A Hub that restarts with a different `XENON_SECRETS_KEY` cannot read stored keys; the
  organisation sees "off" with the reason and types the key again.
- Not built: a per-user key, usage limits, streaming, tool use.
