-- AlterTable
ALTER TABLE "EtsyConnection" ADD COLUMN "scopes" TEXT NOT NULL DEFAULT 'listings_r shops_r';

-- AlterTable
ALTER TABLE "EtsyOAuthState" ADD COLUMN "scopes" TEXT NOT NULL DEFAULT 'listings_r shops_r';

-- AlterTable
ALTER TABLE "ImportedListing" ADD COLUMN "origin" TEXT NOT NULL DEFAULT 'etsy';

-- CreateTable
CREATE TABLE "ExportSettings" (
    "shop" TEXT NOT NULL,
    "whoMade" TEXT NOT NULL DEFAULT 'i_did',
    "whenMade" TEXT NOT NULL DEFAULT 'made_to_order',
    "isSupply" BOOLEAN NOT NULL DEFAULT false,
    "taxonomyId" INTEGER,
    "taxonomyPath" TEXT,
    "shippingProfileId" TEXT,
    "readinessStateId" TEXT,
    "returnPolicyId" TEXT,
    "priceAdjustment" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "untrackedQuantity" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExportSettings_pkey" PRIMARY KEY ("shop")
);

-- CreateIndex
CREATE INDEX "ImportedListing_shop_shopifyProductId_idx" ON "ImportedListing"("shop", "shopifyProductId");
