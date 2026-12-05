-- An Appium session of /wd/hub, recorded when its request is stored (docs/adr/0032), so the
-- take-control network route refuses it from what Postgres holds, after a Hub restart too.
ALTER TABLE "session_requests" ADD COLUMN "webdriver" BOOLEAN NOT NULL DEFAULT false;
