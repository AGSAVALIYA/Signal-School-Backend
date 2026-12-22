-- Index-only reads (the dashboard's covering index, 0004) skip the table only for pages that were vacuumed. By default an
-- insert-only table is vacuumed after 20% growth, which for years of attendance is months: the last 30 days, the only
-- ones the dashboard reads, were always read from the table as well (43 ms instead of 8 ms for 1,200 children).
-- Vacuum every ~2,000 new or changed marks instead; each run touches only the new pages.
ALTER TABLE attendance SET (
  autovacuum_vacuum_insert_scale_factor = 0, autovacuum_vacuum_insert_threshold = 2000,
  autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 2000,
  autovacuum_analyze_scale_factor = 0.02
);
