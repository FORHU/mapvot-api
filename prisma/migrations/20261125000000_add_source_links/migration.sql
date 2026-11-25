-- CreateEnum
CREATE TYPE "LinkStance" AS ENUM ('against', 'support');

-- CreateTable
CREATE TABLE "SourceLink" (
    "id" TEXT NOT NULL,
    "clusterId" TEXT NOT NULL,
    "parentId" TEXT,
    "stance" "LinkStance" NOT NULL,
    "url" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "title" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SourceLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LinkAdd" (
    "linkId" TEXT NOT NULL,
    "raterHash" CHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LinkAdd_pkey" PRIMARY KEY ("linkId","raterHash")
);

-- CreateTable
CREATE TABLE "LinkMark" (
    "id" TEXT NOT NULL,
    "linkId" TEXT NOT NULL,
    "raterHash" CHAR(64) NOT NULL,
    "mark" "RatingIndicator" NOT NULL,
    "lieSourceUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LinkMark_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SourceLink_clusterId_idx" ON "SourceLink"("clusterId");
CREATE INDEX "SourceLink_parentId_idx" ON "SourceLink"("parentId");
CREATE UNIQUE INDEX "LinkMark_linkId_raterHash_key" ON "LinkMark"("linkId", "raterHash");
CREATE INDEX "LinkMark_linkId_idx" ON "LinkMark"("linkId");

-- AddForeignKey
ALTER TABLE "SourceLink" ADD CONSTRAINT "SourceLink_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "ClusterNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SourceLink" ADD CONSTRAINT "SourceLink_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "SourceLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LinkAdd" ADD CONSTRAINT "LinkAdd_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "SourceLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LinkMark" ADD CONSTRAINT "LinkMark_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "SourceLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written (Prisma can't express these).
-- One link per URL, parent and side; a headline-level link has parentId NULL, so NULLs must collide (PG 15+).
CREATE UNIQUE INDEX "SourceLink_parent_stance_url_key"
    ON "SourceLink"("clusterId", "parentId", "stance", "url") NULLS NOT DISTINCT;
-- A "lie" mark must carry a source.
ALTER TABLE "LinkMark" ADD CONSTRAINT "LinkMark_lie_source_check"
    CHECK ("mark" <> 'lie'::"RatingIndicator" OR "lieSourceUrl" IS NOT NULL);
