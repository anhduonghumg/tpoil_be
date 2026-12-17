BEGIN;
-- CreateTable
CREATE TABLE "public"."ArchivePlace" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "parentId" UUID,

    CONSTRAINT "ArchivePlace_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."ArchiveRecord" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v7(),
    "placeId" UUID NOT NULL,
    "position" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "department" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "year" INTEGER,
    "documents" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArchiveRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."ArchiveLink" (
    "source" TEXT NOT NULL,
    "sourceId" UUID NOT NULL,
    "recordId" UUID NOT NULL,

    CONSTRAINT "ArchiveLink_pkey" PRIMARY KEY ("source","sourceId")
);

-- CreateIndex
CREATE UNIQUE INDEX "ArchivePlace_parentId_label_key" ON "public"."ArchivePlace"("parentId", "label");

-- CreateIndex
CREATE INDEX "ArchiveRecord_department_category_year_idx" ON "public"."ArchiveRecord"("department", "category", "year");

-- CreateIndex
CREATE UNIQUE INDEX "ArchiveRecord_placeId_position_key" ON "public"."ArchiveRecord"("placeId", "position");

-- CreateIndex
CREATE INDEX "ArchiveLink_recordId_idx" ON "public"."ArchiveLink"("recordId");

-- AddForeignKey
ALTER TABLE "public"."ArchivePlace" ADD CONSTRAINT "ArchivePlace_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "public"."ArchivePlace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."ArchiveRecord" ADD CONSTRAINT "ArchiveRecord_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "public"."ArchivePlace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."ArchiveLink" ADD CONSTRAINT "ArchiveLink_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "public"."ArchiveRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;


CREATE UNIQUE INDEX "ArchivePlace_root_label" ON "ArchivePlace" ("label") WHERE "parentId" IS NULL;
ALTER TABLE "ArchivePlace" ADD CONSTRAINT "ArchivePlace_kind" CHECK (
 ("kind" = 'warehouse' AND "parentId" IS NULL) OR
 ("kind" IN ('rack','level','box','book') AND "parentId" IS NOT NULL)
);
INSERT INTO "ArchivePlace" ("kind","label") VALUES ('warehouse','Kho 01'),('warehouse','Kho 02');
INSERT INTO "Module" ("code","name","updatedAt") VALUES ('archive','Kho hồ sơ',NOW());
INSERT INTO "Permission" ("moduleId","code","name","updatedAt")
SELECT m.id,p.code,p.name,NOW() FROM "Module" m CROSS JOIN
(VALUES ('archive.view','Xem toàn kho hồ sơ'),('archive.manage','Quản lý toàn kho hồ sơ')) p(code,name)
WHERE m.code='archive';
COMMIT;
