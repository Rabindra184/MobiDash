/**
 * The live inspector's calls (docs/adr/0042) over the dashboard's own transports: `/wd/hub` with
 * the viewer's credential for its own Appium session, `/xenon/api` for an inspector attached to a
 * running test (read only). The calls themselves are in `client.ts`, tested with fakes.
 */
import { hubFetch, wdFetch } from '../api';
import { makeInspectorClient } from './client';
import type { WireFetch } from './wire';

export { attachInspection, ReadOnlyError } from './client';
export type { InspectorSession, VerifyResult } from './client';
export { WebDriverError } from './wire';
export type { InventoryWord, VisionMatch, VisionStrategy } from './wire';

const wd: WireFetch = (path, init) => wdFetch(path, init);
/** The v1 API, with the cookie's CSRF token or the key, for an attached inspector's reads. */
const api: WireFetch = (path, init) =>
  hubFetch(path, {
    ...init,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
  });

export const {
  startInspection,
  endInspection,
  pageSource,
  windowSize,
  verifyLocator,
  elementText,
  pointer,
  back,
  testLocator,
  uiInventory,
  keepAlive,
} = makeInspectorClient(wd, api);
