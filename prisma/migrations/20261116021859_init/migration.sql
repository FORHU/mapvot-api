-- pgvector for ClusterNode.embedding
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateEnum
CREATE TYPE "CyclePhase" AS ENUM ('SHOCK_0_6H', 'MATURITY_6_12H');

-- CreateEnum
CREATE TYPE "NewsCategory" AS ENUM ('Economic', 'Political', 'Social');

-- CreateTable
CREATE TABLE "Cycle" (
    "id" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "phase" "CyclePhase" NOT NULL DEFAULT 'SHOCK_0_6H',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Cycle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClusterNode" (
    "id" TEXT NOT NULL,
    "cycleId" TEXT NOT NULL,
    "l1Theme" TEXT NOT NULL,
    "l2Category" "NewsCategory" NOT NULL,
    "aiSummary" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "sentimentScore" DOUBLE PRECISION NOT NULL,
    "articleCount" INTEGER NOT NULL DEFAULT 1,
    "embedding" vector(1536) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClusterNode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArticleLink" (
    "id" TEXT NOT NULL,
    "clusterId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "publisher" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "city" TEXT NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "initialSentiment" DOUBLE PRECISION NOT NULL,
    "category" "NewsCategory" NOT NULL,
    "similarity" DOUBLE PRECISION,
    "batchId" TEXT NOT NULL,
    "sourceAgent" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArticleLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Cycle_isActive_idx" ON "Cycle"("isActive");

-- CreateIndex
CREATE INDEX "ClusterNode_cycleId_articleCount_idx" ON "ClusterNode"("cycleId", "articleCount" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "ArticleLink_sourceUrl_key" ON "ArticleLink"("sourceUrl");

-- CreateIndex
CREATE INDEX "ArticleLink_clusterId_idx" ON "ArticleLink"("clusterId");

-- AddForeignKey
ALTER TABLE "ClusterNode" ADD CONSTRAINT "ClusterNode_cycleId_fkey" FOREIGN KEY ("cycleId") REFERENCES "Cycle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArticleLink" ADD CONSTRAINT "ArticleLink_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "ClusterNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Only one active cycle at a time
CREATE UNIQUE INDEX "Cycle_single_active_key" ON "Cycle" ("isActive") WHERE "isActive";

-- Approximate nearest-neighbour search on cosine distance
CREATE INDEX "ClusterNode_embedding_hnsw_idx" ON "ClusterNode" USING hnsw ("embedding" vector_cosine_ops);
