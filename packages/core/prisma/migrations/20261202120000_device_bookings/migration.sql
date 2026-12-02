-- Device bookings: slots on a device's calendar (XEN-132).
CREATE TABLE "device_bookings" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "owner_type" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "team_id" TEXT,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "ends_at" TIMESTAMP(3) NOT NULL,
    "state" TEXT NOT NULL,
    "delay_reason" TEXT,
    "note" TEXT,
    "lease_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_bookings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "device_booking_events" (
    "id" BIGSERIAL NOT NULL,
    "organization_id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "reason" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_booking_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "device_bookings_organization_id_starts_at_idx" ON "device_bookings"("organization_id", "starts_at");
CREATE INDEX "device_bookings_state_starts_at_idx" ON "device_bookings"("state", "starts_at");
-- The per-device scan for overlaps and the quiet window only ever reads open bookings.
CREATE INDEX "device_bookings_device_open_idx" ON "device_bookings"("device_id", "starts_at")
  WHERE "state" IN ('scheduled', 'delayed', 'active');
CREATE INDEX "device_booking_events_organization_id_id_idx" ON "device_booking_events"("organization_id", "id");

ALTER TABLE "device_bookings" ADD CONSTRAINT "device_bookings_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "device_booking_events" ADD CONSTRAINT "device_booking_events_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "device_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
