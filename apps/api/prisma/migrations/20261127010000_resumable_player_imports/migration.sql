-- Additive migration. Drain old processing jobs before activating lease-aware workers.
ALTER TABLE "queue_jobs"
  ADD COLUMN "request_key" TEXT,
  ADD COLUMN "request_hash" TEXT,
  ADD COLUMN "recovery_version" TEXT,
  ADD COLUMN "worker_id" TEXT,
  ADD COLUMN "lease_version" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lease_until" TIMESTAMP(3),
  ADD COLUMN "heartbeat_at" TIMESTAMP(3),
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "next_retry_at" TIMESTAMP(3),
  ADD COLUMN "last_error_code" TEXT,
  ADD COLUMN "completed_units" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "total_units" INTEGER;

CREATE UNIQUE INDEX "queue_jobs_request_key_key" ON "queue_jobs"("ip_hash","kind","request_key");
CREATE TABLE "queue_job_units" (
  "job_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "input_hash" TEXT NOT NULL,
  "result" JSONB NOT NULL,
  "completed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "queue_job_units_pkey" PRIMARY KEY ("job_id","key"),
  CONSTRAINT "queue_job_units_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "queue_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
