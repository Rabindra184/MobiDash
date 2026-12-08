-- How an ended session request was ended, for the path still writing its history.
ALTER TABLE "session_requests" ADD COLUMN "end_result" TEXT;
