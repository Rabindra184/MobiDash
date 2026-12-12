#!/usr/bin/env node
// Generates packages/core/src/protocol/v1.generated.ts from proto/node-v1/protocol.schema.json.
// Run: pnpm --filter @xenon-device-management/core proto:gen   (add --check to fail when the file is stale)
const fs = require('fs');
const path = require('path');
const { compile } = require('json-schema-to-typescript');

const schemaPath = path.resolve(__dirname, '../../../proto/node-v1/protocol.schema.json');
const outPath = path.resolve(__dirname, '../src/protocol/v1.generated.ts');

async function main() {
  const raw = fs.readFileSync(schemaPath, 'utf8');
  const schema = JSON.parse(raw);
  const types = await compile(JSON.parse(raw), 'NodeProtocolV1Message', {
    bannerComment: '',
    additionalProperties: true,
    style: { singleQuote: true, printWidth: 100, trailingComma: 'all' },
  });
  // MediaMeta and MediaInput describe the media channel, outside the message union, so the
  // compiler does not reach them from the root. Compile each on its own; shared types such as
  // FencingToken are already declared above.
  let media = '';
  for (const name of [
    'MediaMeta',
    'MediaInput',
    'MediaKeyframeRequest',
    'TunnelRequest',
    'TunnelResponse',
    'LogBatch',
    'AutomationStartResult',
  ]) {
    media +=
      '\n' +
      (await compile({ ...schema.definitions[name], definitions: schema.definitions }, name, {
        bannerComment: '',
        additionalProperties: true,
        style: { singleQuote: true, printWidth: 100, trailingComma: 'all' },
      }));
  }
  // Drop declarations the main pass already emitted, with their doc comments. Shared types are
  // one-line aliases (FencingToken); a shared interface would need handling here.
  const declared = new Set(
    [...types.matchAll(/^export (?:type|interface) (\w+)/gm)].map((m) => m[1]),
  );
  media = media.replace(
    /(\/\*\*(?:(?!\*\/)[\s\S])*\*\/\n)?export type (\w+) = [^\n]*;\n/g,
    (whole, _comment, name) => (declared.has(name) ? '' : whole),
  );
  for (const [, name] of media.matchAll(/^export interface (\w+)/gm)) {
    if (declared.has(name)) throw new Error(`${name} is declared twice; extend the de-duplication`);
  }
  const output =
    '// GENERATED from proto/node-v1/protocol.schema.json by scripts/generate-protocol.js.\n' +
    '// Do not edit. Run `pnpm --filter @xenon-device-management/core proto:gen` after changing the schema.\n\n' +
    types +
    media +
    '\nexport const NODE_PROTOCOL_V1_SCHEMA = ' +
    JSON.stringify(schema, null, 2) +
    ' as const;\n';
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
    if (current !== output) {
      console.error('v1.generated.ts is stale; run `pnpm --filter @xenon-device-management/core proto:gen`.');
      process.exit(1);
    }
    return;
  }
  fs.writeFileSync(outPath, output);
  console.log('wrote ' + path.relative(process.cwd(), outPath));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
