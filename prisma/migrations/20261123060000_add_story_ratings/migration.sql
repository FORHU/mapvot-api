-- CreateEnum
CREATE TYPE "RatingIndicator" AS ENUM ('mis', 'bias', 'lie', 'trust', 'acc', 'rec');

-- CreateTable
CREATE TABLE "StoryRating" (
    "id" TEXT NOT NULL,
    "clusterId" TEXT NOT NULL,
    "raterHash" CHAR(64) NOT NULL,
    "picks" "RatingIndicator"[],
    "lieSourceUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoryRating_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StoryRating_clusterId_raterHash_key" ON "StoryRating"("clusterId", "raterHash");

-- AddForeignKey
ALTER TABLE "StoryRating" ADD CONSTRAINT "StoryRating_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "ClusterNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written (Prisma can't express these): exactly two different picks,
-- and a "lie" pick must carry a source.
ALTER TABLE "StoryRating" ADD CONSTRAINT "StoryRating_two_picks_check"
    CHECK (cardinality("picks") = 2 AND "picks"[1] <> "picks"[2]);
ALTER TABLE "StoryRating" ADD CONSTRAINT "StoryRating_lie_source_check"
    CHECK ('lie'::"RatingIndicator" <> ALL ("picks") OR "lieSourceUrl" IS NOT NULL);
