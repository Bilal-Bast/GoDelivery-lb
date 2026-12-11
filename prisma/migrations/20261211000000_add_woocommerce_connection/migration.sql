-- CreateTable
CREATE TABLE "WooCommerceConnection" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "webhookToken" TEXT NOT NULL,
    "siteUrl" TEXT NOT NULL,
    "webhookSecret" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WooCommerceConnection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WooCommerceConnection_merchantId_key" ON "WooCommerceConnection"("merchantId");

-- CreateIndex
CREATE UNIQUE INDEX "WooCommerceConnection_webhookToken_key" ON "WooCommerceConnection"("webhookToken");

-- AddForeignKey
ALTER TABLE "WooCommerceConnection" ADD CONSTRAINT "WooCommerceConnection_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
