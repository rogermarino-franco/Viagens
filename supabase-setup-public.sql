-- EXECUTE uma vez no Supabase > SQL Editor > New query.
-- Este script migra registros anteriores e abre um único roteiro compartilhado.
-- Aviso: o conteúdo e os anexos ficarão acessíveis sem login para qualquer pessoa
-- que conheça o projeto. Não use para documentos pessoais ou confidenciais.

create table if not exists public.shared_trip_data (
  id text primary key check (id = 'shared'),
  payload jsonb not null default '{"stops":[]}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.shared_trip_data enable row level security;
grant select, insert, update on public.shared_trip_data to anon, authenticated;

drop policy if exists "Public can read shared trip" on public.shared_trip_data;
drop policy if exists "Public can create shared trip" on public.shared_trip_data;
drop policy if exists "Public can update shared trip" on public.shared_trip_data;
create policy "Public can read shared trip" on public.shared_trip_data
  for select to anon, authenticated using (id = 'shared');
create policy "Public can create shared trip" on public.shared_trip_data
  for insert to anon, authenticated with check (id = 'shared');
create policy "Public can update shared trip" on public.shared_trip_data
  for update to anon, authenticated using (id = 'shared') with check (id = 'shared');

-- Migra as paradas que já estavam na tabela privada trip_data, se ela existir.
do $$
begin
  if to_regclass('public.trip_data') is not null then
    execute $q$
      insert into public.shared_trip_data (id, payload, updated_at)
      select 'shared', jsonb_build_object('stops', coalesce(jsonb_agg(item.stop), '[]'::jsonb)), now()
      from public.trip_data td
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(td.payload->'stops') = 'array' then td.payload->'stops' else '[]'::jsonb end
      ) as item(stop)
      on conflict (id) do nothing
    $q$;
  end if;
end $$;

-- Bucket privado com políticas públicas via API: download e upload funcionam
-- sem login, mas os arquivos não são listados como uma URL pública estática.
insert into storage.buckets (id, name, public, file_size_limit)
values ('trip-files', 'trip-files', false, 20971520)
on conflict (id) do update set public = false, file_size_limit = 20971520;

drop policy if exists "Public can read trip files" on storage.objects;
drop policy if exists "Public can upload trip files" on storage.objects;
drop policy if exists "Public can update trip files" on storage.objects;
create policy "Public can read trip files" on storage.objects
  for select to anon, authenticated using (bucket_id = 'trip-files');
create policy "Public can upload trip files" on storage.objects
  for insert to anon, authenticated with check (bucket_id = 'trip-files');
create policy "Public can update trip files" on storage.objects
  for update to anon, authenticated using (bucket_id = 'trip-files') with check (bucket_id = 'trip-files');
