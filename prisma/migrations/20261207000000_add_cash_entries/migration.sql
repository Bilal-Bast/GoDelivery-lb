-- CreateEnum
CREATE TYPE "CashEntryType" AS ENUM ('CASH_IN', 'CASH_OUT');

-- CreateEnum
CREATE TYPE "CashEntryMethod" AS ENUM ('CASH', 'WISH');

-- CreateTable
CREATE TABLE "CashEntry" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "CashEntryType" NOT NULL,
    "method" "CashEntryMethod" NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,

    CONSTRAINT "CashEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CashEntry_createdAt_idx" ON "CashEntry"("createdAt");

-- CreateIndex
CREATE INDEX "CashEntry_name_idx" ON "CashEntry"("name");

-- AddForeignKey
ALTER TABLE "CashEntry" ADD CONSTRAINT "CashEntry_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
