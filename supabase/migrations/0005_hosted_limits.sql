-- Measured on hosted Supabase: a request is stopped after 2 s of CPU, so one credit now reads four passages instead of eight.
-- A stopped request can't give its credit back. No call lives longer than a few seconds, so 30 s is long enough to hold it.
alter table public.settings alter column hold_seconds set default 30, alter column daily_calls_per_person set default 120;
-- 120 a day: the longest transcript takes 100 calls, and some must be left for searching.
update public.settings set hold_seconds = 30, daily_calls_per_person = 120;
