-- A second, deeper tier of "mastered" — words pressed "Mastered" a second
-- time, during a rehearsal round this time rather than normal practice.
-- These are the truly trivial words (mar7aba, walla...) that the user never
-- wants surfaced in rehearsal by default; `mastered` alone still means
-- "retired from daily practice" as before (see add_mastered.sql). The
-- rehearse screen in js/app.js lets the user pick between the two pools.

alter table public.progress
  add column if not exists simple boolean not null default false;
