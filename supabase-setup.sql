-- Execute no Supabase: SQL Editor > New query > Run.
-- A tabela guarda apenas dados do usuário autenticado. Anexos ficam em bucket privado.
create table if not exists public.trip_data (
  user_id uuid primary key references auth.users(id) on delete cascade,
  payload jsonb not null default '{"stops":[]}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.trip_data enable row level security;

-- Limpa políticas de mesmo nome, para que este arquivo possa ser executado novamente.
drop policy if exists "Users can read own trip" on public.trip_data;
drop policy if exists "Users can insert own trip" on public.trip_data;
drop policy if exists "Users can update own trip" on public.trip_data;
drop policy if exists "Users can delete own trip" on public.trip_data;

create policy "Users can read own trip" on public.trip_data
  for select to authenticated using (auth.uid() = user_id);
create policy "Users can insert own trip" on public.trip_data
  for insert to authenticated with check (auth.uid() = user_id);
create policy "Users can update own trip" on public.trip_data
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Users can delete own trip" on public.trip_data
  for delete to authenticated using (auth.uid() = user_id);

insert into storage.buckets (id, name, public, file_size_limit)
values ('trip-files', 'trip-files', false, 20971520)
on conflict (id) do update set public = false, file_size_limit = 20971520;

drop policy if exists "Users can read own trip files" on storage.objects;
drop policy if exists "Users can upload own trip files" on storage.objects;
drop policy if exists "Users can update own trip files" on storage.objects;
drop policy if exists "Users can delete own trip files" on storage.objects;

create policy "Users can read own trip files" on storage.objects
  for select to authenticated using (
    bucket_id = 'trip-files' and (storage.foldername(name))[1] = auth.uid()::text
  );
create policy "Users can upload own trip files" on storage.objects
  for insert to authenticated with check (
    bucket_id = 'trip-files' and (storage.foldername(name))[1] = auth.uid()::text
  );
create policy "Users can update own trip files" on storage.objects
  for update to authenticated using (
    bucket_id = 'trip-files' and (storage.foldername(name))[1] = auth.uid()::text
  ) with check (
    bucket_id = 'trip-files' and (storage.foldername(name))[1] = auth.uid()::text
  );
create policy "Users can delete own trip files" on storage.objects
  for delete to authenticated using (
    bucket_id = 'trip-files' and (storage.foldername(name))[1] = auth.uid()::text
  );
