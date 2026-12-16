-- Drop the memory graph, files, aliases and transfer tables (#1766): the
-- native memory API keeps memory_units and its observation rows.
DROP TABLE "memory_relations";
DROP TABLE "memory_entities";
DROP TABLE "memory_files";
DROP TABLE "memory_transfer_archives";
DROP TABLE "memory_bank_aliases";
DROP TABLE "memory_unit_entities";
