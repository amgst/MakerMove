-- CreateTable
CREATE TABLE "EtsyConnection" (
    "shop" TEXT NOT NULL,
    "etsyUserId" TEXT NOT NULL,
    "etsyShopId" TEXT NOT NULL,
    "etsyShopName" TEXT NOT NULL,
    "etsyShopUrl" TEXT,
    "etsyCurrency" TEXT,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EtsyConnection_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "EtsyOAuthState" (
    "state" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EtsyOAuthState_pkey" PRIMARY KEY ("state")
);

-- CreateTable
CREATE TABLE "ImportSettings" (
    "shop" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "publish" BOOLEAN NOT NULL DEFAULT false,
    "syncInventory" BOOLEAN NOT NULL DEFAULT true,
    "priceAdjustment" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "extraTag" TEXT NOT NULL DEFAULT 'etsy-import',
    "vendor" TEXT NOT NULL DEFAULT '',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportSettings_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "ImportedListing" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "etsyListingId" TEXT NOT NULL,
    "shopifyProductId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ImportedListing_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EtsyOAuthState_createdAt_idx" ON "EtsyOAuthState"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ImportedListing_shop_etsyListingId_key" ON "ImportedListing"("shop", "etsyListingId");

-- CreateIndex
CREATE INDEX "ImportedListing_shop_importedAt_idx" ON "ImportedListing"("shop", "importedAt");
