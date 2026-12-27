-- Additive transfer metadata. Pre-existing singleton rows keep their original paths.
create schema if not exists file_ops;
revoke all on schema file_ops from public, anon;
grant usage on schema file_ops to authenticated, service_role;

alter table public.transfers
 add column if not exists part_paths text[],
 add column if not exists size_bytes bigint,
 add column if not exists claim_receipt uuid,
 add column if not exists received_at timestamptz,
 add column if not exists revoked_at timestamptz;
create unique index if not exists file_receipts on public.transfers(claim_receipt) where claim_receipt is not null;
create index if not exists transfer_age on public.transfers(created_at);
create index if not exists transfer_first_part on public.transfers(object_path);
create table file_ops.retired (code text primary key, until_at timestamptz not null);
create table file_ops.limits (client_key text primary key, since timestamptz not null, n int not null);
revoke all on all tables in schema file_ops from public, anon, authenticated;

create function file_ops.is_admin() returns boolean language sql stable set search_path='' as $$
 select coalesce(auth.uid() is not null and lower(auth.jwt()->>'email')='admin@email.com',false)
$$;

-- A single allocator covers registration and reissue. Keep the old code reserved
-- until the original transfer expires, including when it has already been used.
create function file_ops.issue() returns text language plpgsql set search_path='' as $$
declare result text;
begin
 perform pg_advisory_xact_lock(92746120);
 select v into result from (select lpad(i::text,3,'0') as v from generate_series(0,999) i) pool
 where not exists(select 1 from public.transfers t where t.code=pool.v)
   and not exists(select 1 from file_ops.retired r where r.code=pool.v and r.until_at > now())
 order by gen_random_uuid() limit 1;
 if result is null then raise exception 'All codes are in use. Try again after expiry.'; end if;
 return result;
end $$;

create function file_ops.register_upload(p_paths text[],p_original_name text,p_content_type text,p_size_bytes bigint)
 returns text language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); result text; parts int:=cardinality(p_paths); folder text;
begin
 if actor is null or not (file_ops.is_admin() or coalesce(lower(auth.jwt()->>'email')='upload-user@example.com',false)) then
   raise exception 'Upload account required'; end if;
 if parts is null or parts not between 1 and 999 or p_size_bytes is null or p_size_bytes<0 or
    parts<>greatest(1,ceil(p_size_bytes/52428800.0)) or
    (parts>1 and not file_ops.is_admin()) or coalesce(length(trim(p_original_name)),0) not between 1 and 512
    or length(p_content_type)>255 then raise exception 'Invalid file metadata'; end if;
 folder:=split_part(p_paths[1],'/',2);
 if folder !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' or exists(
   select 1 from unnest(p_paths) with ordinality as f(path,idx)
   left join storage.objects o on o.bucket_id='private-send-files' and o.name=f.path
   where f.path !~ ('^v2/'||folder||'/'||lpad(f.idx::text,3,'0')||'([.][a-z0-9]{1,16})?$')
     or o.owner_id is distinct from actor::text or o.created_at < now()-interval '1 day'
     or (o.metadata->>'size')::bigint is distinct from
        case when f.idx<parts then 52428800::bigint else p_size_bytes-52428800::bigint*(parts-1) end
 ) then raise exception 'Missing or invalid file part'; end if;
 result:=file_ops.issue();
 if exists(select 1 from public.transfers where object_path=p_paths[1]) then raise exception 'Already registered'; end if;
 insert into public.transfers(code,object_path,original_name,content_type,created_at,part_paths,size_bytes)
 values(result,p_paths[1],p_original_name,p_content_type,now(),p_paths,p_size_bytes);
 return result;
end $$;

create function file_ops.admin_list() returns setof jsonb language plpgsql security definer set search_path='' as $$
begin
 if not file_ops.is_admin() then raise exception 'Admin required'; end if;
 return query select jsonb_build_object('id',t.object_path,'code',t.code,'original_name',t.original_name,
 'content_type',t.content_type,'created_at',t.created_at,'code_used_at',t.code_used_at,
 'received_at',t.received_at,'revoked_at',t.revoked_at,'size_bytes',t.size_bytes,
 'paths',coalesce(t.part_paths,array[t.object_path]))
 from public.transfers t where t.created_at>now()-interval '7 days' order by t.created_at desc;
end $$;

create function file_ops.change_code(p_id text,p_expected_code text,reissue boolean)
 returns text language plpgsql security definer set search_path='' as $$
declare current_item public.transfers%rowtype; replacement text;
begin
 if not file_ops.is_admin() then raise exception 'Admin required'; end if;
 select * into current_item from public.transfers
 where code=p_expected_code and object_path=p_id and created_at>now()-interval '7 days' for update;
 if not found then raise exception 'Expired or changed. Refresh and retry.'; end if;
 if reissue then
   replacement:=file_ops.issue();
   insert into file_ops.retired(code,until_at) values(p_expected_code,current_item.created_at+interval '7 days')
     on conflict(code) do update set until_at=excluded.until_at;
   update public.transfers set code=replacement,code_used_at=null,claim_receipt=null,
    revoked_at=null,received_at=null where code=p_expected_code;
   return replacement;
 end if;
 update public.transfers set revoked_at=coalesce(revoked_at,now()),claim_receipt=null
   where code=p_expected_code;
 return p_expected_code;
end $$;

create function public.file_register(p_paths text[],p_original_name text,p_content_type text,p_size_bytes bigint)
 returns text language sql security invoker set search_path='' as $$select file_ops.register_upload($1,$2,$3,$4)$$;
create function public.file_admin_list() returns setof jsonb language sql security invoker set search_path=''
 as $$select * from file_ops.admin_list()$$;
create function public.file_reissue(p_id text,p_expected_code text) returns text language sql security invoker set search_path=''
 as $$select file_ops.change_code($1,$2,true)$$;
create function public.file_revoke(p_id text,p_expected_code text) returns boolean language sql security invoker set search_path=''
 as $$select file_ops.change_code($1,$2,false) is not null$$;

-- These RPCs run exclusively behind the delivery Edge Function.
create function public.file_claim(p_code text,p_receipt uuid,p_client text) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare item public.transfers%rowtype; attempts int;
begin
 if p_receipt is null or p_code !~ '^([0-9]{3}|[0-9]{6})$' then return null; end if;
 insert into file_ops.limits as l(client_key,since,n) values (p_client,now(),1)
 on conflict(client_key) do update set
   n=case when l.since<now()-interval '1 minute' then 1 else least(l.n+1,1000) end,
   since=case when l.since<now()-interval '1 minute' then now() else l.since end
 returning n into attempts;
 if attempts>30 then return jsonb_build_object('limited',true); end if;
 select * into item from public.transfers t where t.code=p_code
   and t.created_at>now()-interval '7 days' and t.revoked_at is null and t.received_at is null
   and (t.code_used_at is null or (t.claim_receipt=p_receipt and t.code_used_at>now()-interval '2 minutes'))
   for update;
 if not found then return null; end if;
 if item.code_used_at is null then
   update public.transfers set code_used_at=now(),claim_receipt=p_receipt where code=item.code;
 end if;
 return jsonb_build_object('paths',coalesce(item.part_paths,array[item.object_path]),
   'original_name',item.original_name,'size_bytes',item.size_bytes,'created_at',item.created_at,
   'content_type',item.content_type);
end $$;

create function public.file_received(p_receipt uuid) returns boolean language plpgsql security invoker set search_path='' as $$
begin
 update public.transfers set received_at=coalesce(received_at,now())
   where claim_receipt=p_receipt and revoked_at is null and created_at>now()-interval '7 days'
   and code_used_at>now()-interval '1 day';
 return found;
end $$;
grant select,insert,update,delete on file_ops.limits to service_role;
grant select,update,delete on public.transfers to service_role;

-- Only the owner can undo an unregistered upload. Admin reads continue through existing storage policy.
create function file_ops.can_clean_upload(path text) returns boolean language sql stable security definer set search_path=''
 as $$select not exists(select 1 from public.transfers t where t.part_paths @> array[path])$$;
create policy "v2 uploader cleanup read" on storage.objects for select to authenticated
 using (bucket_id='private-send-files' and name like 'v2/%' and owner_id=(select auth.uid())::text and file_ops.can_clean_upload(name));
create policy "v2 uploader cleanup delete" on storage.objects for delete to authenticated
 using (bucket_id='private-send-files' and name like 'v2/%' and owner_id=(select auth.uid())::text and file_ops.can_clean_upload(name));

revoke execute on all functions in schema file_ops from public,anon,authenticated;
grant execute on function file_ops.is_admin(),file_ops.register_upload(text[],text,text,bigint),
 file_ops.change_code(text,text,boolean),file_ops.admin_list(),file_ops.can_clean_upload(text) to authenticated;
revoke execute on function public.file_register(text[],text,text,bigint), public.file_admin_list(),
 public.file_reissue(text,text), public.file_revoke(text,text),public.file_claim(text,uuid,text),
 public.file_received(uuid) from public,anon,authenticated;
grant execute on function public.file_register(text[],text,text,bigint), public.file_admin_list(),
 public.file_reissue(text,text), public.file_revoke(text,text) to authenticated;
grant execute on function public.file_claim(text,uuid,text), public.file_received(uuid) to service_role;
notify pgrst,'reload schema';
