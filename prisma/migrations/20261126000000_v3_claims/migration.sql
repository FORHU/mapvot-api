-- MapVot v3: a seventh status for claims, reports, kept voice tallies, and who joined.

-- AlterEnum: "Not related" for off-topic claims (story ratings keep the first six).
ALTER TYPE "RatingIndicator" ADD VALUE 'unrel';

-- AlterTable: where the readers who add and mark claims are from.
ALTER TABLE "LinkAdd" ADD COLUMN "countryCode" CHAR(2);
ALTER TABLE "LinkMark" ADD COLUMN "countryCode" CHAR(2);

-- CreateTable
CREATE TABLE "LinkReport" (
    "linkId" TEXT NOT NULL,
    "raterHash" CHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LinkReport_pkey" PRIMARY KEY ("linkId","raterHash")
);

-- CreateTable
CREATE TABLE "VoiceTally" (
    "linkId" TEXT NOT NULL,
    "hour" TIMESTAMP(3) NOT NULL,
    "emotion" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "VoiceTally_pkey" PRIMARY KEY ("linkId","hour","emotion","status","countryCode")
);

-- CreateTable
CREATE TABLE "Participant" (
    "clusterId" TEXT NOT NULL,
    "raterHash" CHAR(64) NOT NULL,
    "countryCode" CHAR(2),
    "firstAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Participant_pkey" PRIMARY KEY ("clusterId","raterHash")
);

-- CreateIndex
CREATE INDEX "LinkMark_updatedAt_idx" ON "LinkMark"("updatedAt");
CREATE INDEX "VoiceTally_hour_idx" ON "VoiceTally"("hour");
CREATE INDEX "Participant_clusterId_countryCode_idx" ON "Participant"("clusterId", "countryCode");

-- AddForeignKey
ALTER TABLE "LinkReport" ADD CONSTRAINT "LinkReport_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "SourceLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "VoiceTally" ADD CONSTRAINT "VoiceTally_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "SourceLink"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Participant" ADD CONSTRAINT "Participant_clusterId_fkey" FOREIGN KEY ("clusterId") REFERENCES "ClusterNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
