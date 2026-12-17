-- Reenvío manual de correos fallidos (pedido 2026-12-17)
ALTER TABLE "email_logs" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "email_logs" ADD COLUMN "lastAttemptAt" TIMESTAMP(3);

CREATE INDEX "email_logs_status_createdAt_idx" ON "email_logs"("status", "createdAt");
