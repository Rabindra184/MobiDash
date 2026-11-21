#!/usr/bin/env node
// Generates packages/core/src/protocol/v1.generated.ts from proto/node-v1/protocol.schema.json.
// Run: pnpm --filter @xenon/core proto:gen   (add --check to fail when the file is stale)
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
  const output =
    '// GENERATED from proto/node-v1/protocol.schema.json by scripts/generate-protocol.js.\n' +
    '// Do not edit. Run `pnpm --filter @xenon/core proto:gen` after changing the schema.\n\n' +
    types +
    '\nexport const NODE_PROTOCOL_V1_SCHEMA = ' +
    JSON.stringify(schema, null, 2) +
    ' as const;\n';
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
    if (current !== output) {
      console.error('v1.generated.ts is stale; run `pnpm --filter @xenon/core proto:gen`.');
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
