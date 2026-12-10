-- AlterTable
ALTER TABLE "ImportSettings" ADD COLUMN     "autoImport" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "autoImportCheckedAt" TIMESTAMP(3),
ADD COLUMN     "autoImportSince" TIMESTAMP(3),
ADD COLUMN     "generateSkus" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "importReviews" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "priceRounding" TEXT NOT NULL DEFAULT 'none',
ADD COLUMN     "reviewStars" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "reviewsSyncedAt" TIMESTAMP(3),
ADD COLUMN     "skuPrefix" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "ExportSettings" ADD COLUMN     "generateSkus" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "priceRounding" TEXT NOT NULL DEFAULT 'none',
ADD COLUMN     "skuPrefix" TEXT NOT NULL DEFAULT '';

