-- AlterTable
ALTER TABLE "ExportSettings" ADD COLUMN     "ordersCheckedAt" TIMESTAMP(3),
ADD COLUMN     "ordersSince" TIMESTAMP(3),
ADD COLUMN     "syncOrders" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "EtsyOrder" (
    "shop" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "shopifyOrderId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EtsyOrder_pkey" PRIMARY KEY ("shop","receiptId")
);
