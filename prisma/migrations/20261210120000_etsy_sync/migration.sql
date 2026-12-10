-- AlterTable
ALTER TABLE "EtsyOAuthState" ADD COLUMN "returnTo" TEXT;

-- AlterTable
ALTER TABLE "ImportedListing" ADD COLUMN "contentHash" TEXT;

-- AlterTable
ALTER TABLE "ExportSettings" ADD COLUMN "autoUpdate" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "syncStock" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "salesCheckedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "SyncJob" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "shopifyProductId" TEXT NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SyncJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EtsySale" (
    "shop" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EtsySale_pkey" PRIMARY KEY ("shop","transactionId")
);

-- CreateTable
CREATE TABLE "SyncEvent" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SyncEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SyncJob_dueAt_idx" ON "SyncJob"("dueAt");

-- CreateIndex
CREATE UNIQUE INDEX "SyncJob_shop_shopifyProductId_key" ON "SyncJob"("shop", "shopifyProductId");

-- CreateIndex
CREATE INDEX "EtsySale_createdAt_idx" ON "EtsySale"("createdAt");

-- CreateIndex
CREATE INDEX "SyncEvent_shop_createdAt_idx" ON "SyncEvent"("shop", "createdAt");
