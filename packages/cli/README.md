# @xenon-device-management/cli

`xenon`, the command-line client for a Xenon Hub, and `openapi/xenon-v1.yaml`, the OpenAPI 3.1
description of the Hub's `/xenon/api/v1` surface. Usage: [`docs/cli.md`](../../docs/cli.md).

```bash
pnpm --filter @xenon-device-management/cli build
XENON_HUB_URL=https://hub.example.com XENON_API_KEY=xk_... node packages/cli/dist/cli.js devices list
```

- `src/client.ts` holds the table of operations the CLI calls (`OPERATIONS`, by `operationId`)
  and the only code that sends the API key or touches a signed storage URL.
- `src/commands.ts` is one entry per command; add its operations to `OPERATIONS` first.
- Tests run the CLI in-process against a fake Hub (`test/support/fakeHub.ts`).
- Changing a Hub route means changing `openapi/xenon-v1.yaml` in the same change: the Hub's
  `test/openapi/openapi-routes.spec.ts` fails otherwise.
