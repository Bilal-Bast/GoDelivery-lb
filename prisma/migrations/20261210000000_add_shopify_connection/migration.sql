-- AlterTable
ALTER TABLE "Order" ADD COLUMN "externalSource" TEXT,
ADD COLUMN "externalId" TEXT;

-- CreateTable
CREATE TABLE "ShopifyConnection" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "webhookToken" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "webhookSecret" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShopifyConnection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ShopifyConnection_merchantId_key" ON "ShopifyConnection"("merchantId");

-- CreateIndex
CREATE UNIQUE INDEX "ShopifyConnection_webhookToken_key" ON "ShopifyConnection"("webhookToken");

-- CreateIndex
CREATE UNIQUE INDEX "Order_externalSource_externalId_key" ON "Order"("externalSource", "externalId");

-- AddForeignKey
ALTER TABLE "ShopifyConnection" ADD CONSTRAINT "ShopifyConnection_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
