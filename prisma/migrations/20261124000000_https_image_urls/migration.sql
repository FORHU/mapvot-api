-- Only https image links are stored: upgrade existing http links, drop anything else.
UPDATE "ArticleLink" SET "imageUrl" = 'https://' || substring("imageUrl" from 8) WHERE "imageUrl" LIKE 'http://%';
UPDATE "ArticleLink" SET "imageUrl" = NULL WHERE "imageUrl" IS NOT NULL AND "imageUrl" NOT LIKE 'https://%';
UPDATE "ClusterNode" SET "imageUrl" = 'https://' || substring("imageUrl" from 8) WHERE "imageUrl" LIKE 'http://%';
UPDATE "ClusterNode" SET "imageUrl" = NULL WHERE "imageUrl" IS NOT NULL AND "imageUrl" NOT LIKE 'https://%';
