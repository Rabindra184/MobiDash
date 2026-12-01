-- Run by xenon-restore.sh right after a dump is restored, before any Hub starts (ADR-0050), with
-- psql variable `gap`. Also read by the Hub's device-cleanup Postgres suite, which runs these
-- statements one by one, so keep each statement ending in ";" at the end of a line.
BEGIN;

-- Nodes persist the newest fencing token per device (ADR-0004) and refuse anything older. Leases
-- granted after the dump had higher tokens than anything in it, so the restored leases and the
-- restored sequence are both behind what Nodes have seen: new leases would be refused as stale,
-- and so would the cleanup the Hub sends when a restored lease ends (cleanup fences on the
-- device's highest lease token). Shift every restored token past anything issued since, keeping
-- their order. No route takes a token from a client, so nothing outside the Hub breaks.
UPDATE device_leases SET fencing_token = fencing_token + (
  SELECT GREATEST((SELECT last_value FROM device_leases_fencing_token_seq),
                  COALESCE((SELECT max(fencing_token) FROM device_leases), 0)) + :gap);

-- Any device may have been used between the dump and the loss, and nothing in the dump says so:
-- every device owes a cleanup (ADR-0013). No lease is granted on a device with a round open; the
-- Hub's cleanup sweep moves an AVAILABLE or RESERVED one into CLEANUP through the state machine,
-- and every other state reaches CLEANUP on its own way back.
UPDATE "Device" SET cleanup_id = gen_random_uuid()::text, cleanup_attempts = 0,
                    cleanup_not_before = NULL
 WHERE cleanup_id IS NULL;

SELECT setval('device_leases_fencing_token_seq',
  GREATEST((SELECT last_value FROM device_leases_fencing_token_seq),
           COALESCE((SELECT max(fencing_token) FROM device_leases), 0)) + :gap);

COMMIT;
