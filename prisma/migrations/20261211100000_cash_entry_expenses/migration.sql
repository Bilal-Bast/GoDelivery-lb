-- AlterTable
ALTER TABLE "CashEntry" ADD COLUMN "category" TEXT,
ADD COLUMN "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Existing entries happened when they were recorded.
UPDATE "CashEntry" SET "occurredAt" = "createdAt";

-- CreateIndex
CREATE INDEX "CashEntry_occurredAt_idx" ON "CashEntry"("occurredAt");

-- CreateIndex
CREATE INDEX "CashEntry_category_idx" ON "CashEntry"("category");
