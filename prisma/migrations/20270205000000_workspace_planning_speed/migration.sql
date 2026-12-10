-- Radar map row 12 (Q3): the planning speed an arrival time is worked out at. Null = the built-in 50 mph.
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "planning_speed_mph" INTEGER;
