-- The token and login are generated in the database and never returned to browsers.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
create extension if not exists supabase_vault with schema vault;
create table file_ops.maintenance (
 singleton boolean primary key default true check(singleton),
 job_key uuid not null,
 firebase_password uuid not null,
 account text not null,
 firebase_uid text,
 enabled boolean not null default false
);
revoke all on file_ops.maintenance from public,anon,authenticated;
insert into file_ops.maintenance(job_key,firebase_password,account)
values(vault.create_secret(gen_random_uuid()::text||gen_random_uuid()::text,'transfer_worker_auth'),
       vault.create_secret(gen_random_uuid()::text||gen_random_uuid()::text,'note_expiry_login'),
       'expire-'||gen_random_uuid()::text||'@example.invalid');

create function file_ops.worker_login(p_key text) returns jsonb
 language sql security definer set search_path='' as $$
 select jsonb_build_object('email',m.account,'password',pass.decrypted_secret,
   'uid',m.firebase_uid,'enabled',m.enabled)
 from file_ops.maintenance m join vault.decrypted_secrets pass on pass.id=m.firebase_password
 join vault.decrypted_secrets key on key.id=m.job_key
 where key.decrypted_secret=p_key
$$;
create function public.file_worker_login(p_key text) returns jsonb language sql security invoker set search_path=''
 as $$ select file_ops.worker_login($1) $$;
create function file_ops.bind_worker(p_uid text) returns boolean language plpgsql security definer set search_path='' as $$
begin
 if p_uid !~ '^[a-zA-Z0-9_-]{10,128}$' then return false; end if;
 update file_ops.maintenance set firebase_uid=p_uid where firebase_uid is null or firebase_uid=p_uid;
 return found;
end $$;
create function public.file_bind_worker(p_uid text) returns boolean language sql security invoker set search_path=''
 as $$select file_ops.bind_worker($1)$$;

-- Match only this bucket. Keep even very old parts that still have a live transfer.
-- Orphans are removed only when the object itself is at least seven days old.
create function file_ops.expired_files() returns setof text language sql security definer set search_path='' as $$
 select o.name from storage.objects o
 where o.bucket_id='private-send-files' and o.created_at <= now()-interval '7 days'
   and not exists(select 1 from public.transfers t where t.created_at > now()-interval '7 days'
            and (t.object_path=o.name or t.part_paths @> array[o.name]))
 order by o.created_at limit 300
$$;
create function public.file_expired_paths() returns setof text language sql security invoker set search_path=''
 as $$select * from file_ops.expired_files()$$;

create function file_ops.finish_cleanup() returns int language plpgsql security definer set search_path='' as $$
declare affected int;
begin
 -- Storage API deletion must complete first. Partial failures are retried next run.
 delete from public.transfers t where t.created_at<=now()-interval '7 days'
 and not exists(select 1 from storage.objects o where o.bucket_id='private-send-files'
 and (t.object_path=o.name or t.part_paths @> array[o.name]));
 get diagnostics affected = row_count;
 delete from file_ops.retired where until_at<=now();
 delete from file_ops.limits where since<now()-interval '1 day';
 return affected;
end $$;
create function public.file_finish_cleanup() returns int language sql security invoker set search_path=''
 as $$select file_ops.finish_cleanup()$$;
revoke all on function public.file_worker_login(text),public.file_bind_worker(text),public.file_expired_paths(),
 public.file_finish_cleanup(),file_ops.worker_login(text),file_ops.bind_worker(text),
 file_ops.expired_files(),file_ops.finish_cleanup() from public,anon,authenticated;
grant execute on function public.file_worker_login(text),public.file_bind_worker(text),public.file_expired_paths(),
 public.file_finish_cleanup(),file_ops.worker_login(text),file_ops.bind_worker(text),
 file_ops.expired_files(),file_ops.finish_cleanup() to service_role;

-- Runs only as the scheduler owner. The worker verifies a private, per-project bearer.
create function file_ops.dispatch(mode text) returns bigint language plpgsql security definer set search_path='' as $$
declare ticket bigint;
begin
 if mode not in ('provision','check','run') then raise exception 'bad job'; end if;
 select net.http_post(
  url:='https://pnyimurfileqbesoasdl.supabase.co/functions/v1/retention-worker',
  headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||k.decrypted_secret),
  body:=jsonb_build_object('mode',mode),timeout_milliseconds:=60000)
 into ticket from file_ops.maintenance m join vault.decrypted_secrets k on k.id=m.job_key
 where mode<>'run' or m.enabled;
 return ticket;
end $$;
revoke all on function file_ops.dispatch(text) from public,anon,authenticated,service_role;
notify pgrst,'reload schema';
