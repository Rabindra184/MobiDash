/**
 * Guard: device state (lifecycle and connection) is written only by the components that apply the
 * state machine and name a cause for the history (XEN-101). A new file that touches either column
 * fails here until it is reviewed and listed.
 */
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.resolve(process.cwd(), 'src');
const STATE = /lifecycle_state|lifecycleState|connection_state|connectionState/;

/** Apply DeviceStateMachine transitions and call deviceCauseTx before writing. */
const WRITERS = [
  'device/DeviceAdminService.ts',
  'device/DeviceCleanupService.ts',
  'lease/LeaseService.ts',
  'node-gateway/DeviceRegistry.ts',
];
/** Only read the state (filters, responses, messages). */
const READERS = [
  // A booking's sweep reads state to say why a slot is delayed; the grant is LeaseService's (ADR-0057).
  'booking/BookingService.ts',
  'booking/BookingSweeper.ts',
  // A build is offered for reinstall only while the device is in CLEANUP (ADR-0013).
  'apps/CleanupReinstall.ts',
  // The duplicate-identity rule of the grant queries (XEN-104).
  'device/identity.ts',
  // A lease of several devices ends when one is lost (ADR-0030); the MCP tools list devices.
  'lease/SdkLeaseService.ts',
  // Lab health, utilisation, metrics and alerts count and filter devices by state (ADR-0033).
  'lab/AlertService.ts',
  'lab/LabService.ts',
  'mcp/tools.ts',
  'reservation/ReservationManager.ts',
  'routers/v1-device.router.ts',
  'routers/v1-node.router.ts',
];

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('device state writers', () => {
  const touching = sources(SRC)
    .filter((file) => STATE.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
    .sort();

  it('only reviewed files touch the device state columns', () => {
    expect(touching).to.deep.equal([...WRITERS, ...READERS].sort());
  });

  it('every writer names the cause of its changes', () => {
    for (const file of WRITERS) {
      const text = fs.readFileSync(path.join(SRC, file), 'utf8');
      expect(text, file).to.match(/deviceCauseTx\(/);
    }
  });
});
