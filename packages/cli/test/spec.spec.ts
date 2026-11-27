import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import { OPERATIONS } from '../src/client';

/**
 * The CLI is held to the OpenAPI document, which a Hub test holds to the Hub's real routes
 * (`packages/hub/test/openapi/openapi-routes.spec.ts`): so a route the CLI calls exists.
 */
describe('xenon and the OpenAPI document', () => {
  const spec = parse(readFileSync(join(__dirname, '../openapi/xenon-v1.yaml'), 'utf8'));
  const byId = new Map<string, { method: string; path: string }>();
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    for (const [method, op] of Object.entries<any>(item)) {
      byId.set(op.operationId, { method: method.toUpperCase(), path });
    }
  }

  it('is OpenAPI 3.1 and describes itself', () => {
    expect(spec.openapi).to.match(/^3\.1\./);
    expect(spec.info.title).to.be.a('string');
    expect(byId.size).to.be.greaterThan(100);
  });

  it('calls only operations the document describes, by the same method and path', () => {
    for (const [id, [method, path]] of Object.entries(OPERATIONS)) {
      expect(byId.get(id), id).to.deep.equal({ method, path });
    }
  });
});
