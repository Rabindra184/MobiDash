-- XEN-186: the LLM healing tier may send a redacted page source to the organisation's AI
-- provider only when this is on (docs/adr/0047). Off for every existing organisation.
ALTER TABLE "ai_settings" ADD COLUMN "send_page_source" BOOLEAN NOT NULL DEFAULT false;
