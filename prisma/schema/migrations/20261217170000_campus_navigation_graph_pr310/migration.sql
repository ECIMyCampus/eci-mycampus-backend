-- CreateTable
CREATE TABLE "campus_schema"."navigation_nodes" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "has_elevator" BOOLEAN NOT NULL DEFAULT false,
    "building_id" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "navigation_nodes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campus_schema"."navigation_edges" (
    "id" TEXT NOT NULL,
    "from_node_id" TEXT NOT NULL,
    "to_node_id" TEXT NOT NULL,
    "distance_meters" INTEGER NOT NULL,
    "accessible" BOOLEAN NOT NULL DEFAULT true,
    "instruction" TEXT NOT NULL,
    "is_seed_managed" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "navigation_edges_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_navigation_edges_distance_nonnegative" CHECK ("distance_meters" >= 0),
    CONSTRAINT "chk_navigation_edges_distinct_nodes" CHECK ("from_node_id" <> "to_node_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "navigation_nodes_code_key" ON "campus_schema"."navigation_nodes"("code");

-- CreateIndex
CREATE INDEX "navigation_nodes_building_id_idx" ON "campus_schema"."navigation_nodes"("building_id");

-- CreateIndex
CREATE INDEX "navigation_edges_from_node_id_idx" ON "campus_schema"."navigation_edges"("from_node_id");

-- CreateIndex
CREATE INDEX "navigation_edges_to_node_id_idx" ON "campus_schema"."navigation_edges"("to_node_id");

-- CreateIndex
CREATE UNIQUE INDEX "navigation_edges_from_node_id_to_node_id_key" ON "campus_schema"."navigation_edges"("from_node_id", "to_node_id");

-- AddForeignKey
ALTER TABLE "campus_schema"."navigation_nodes" ADD CONSTRAINT "navigation_nodes_building_id_fkey" FOREIGN KEY ("building_id") REFERENCES "campus_schema"."buildings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campus_schema"."navigation_edges" ADD CONSTRAINT "navigation_edges_from_node_id_fkey" FOREIGN KEY ("from_node_id") REFERENCES "campus_schema"."navigation_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campus_schema"."navigation_edges" ADD CONSTRAINT "navigation_edges_to_node_id_fkey" FOREIGN KEY ("to_node_id") REFERENCES "campus_schema"."navigation_nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
