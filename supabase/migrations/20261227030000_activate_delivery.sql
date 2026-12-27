-- Activate after both functions and the corresponding client are ready.
-- Refresh short-lived links during an already claimed multipart transfer.
-- This never accepts a code as a substitute for the original browser receipt.
create function public.file_refresh(p_receipt uuid) returns jsonb
language sql security invoker set search_path='' as $$
 select jsonb_build_object('paths',t.part_paths,'original_name',t.original_name,
   'size_bytes',t.size_bytes,'created_at',t.created_at,'content_type',t.content_type)
 from public.transfers t where t.claim_receipt=p_receipt and cardinality(t.part_paths)>1
   and t.created_at>now()-interval '7 days' and t.revoked_at is null and t.received_at is null
   and t.code_used_at>now()-interval '1 day'
$$;
revoke all on function public.file_refresh(uuid) from public,anon,authenticated;
grant execute on function public.file_refresh(uuid) to service_role;

-- All unauthenticated access to transfer metadata and files now goes through the delivery function.
create policy "Delivery codes via worker only" on public.transfers as restrictive
 for all to anon using(false) with check(false);
create policy "Sender bucket uses signed downloads" on storage.objects as restrictive
 for all to anon using(bucket_id <> 'private-send-files') with check(bucket_id <> 'private-send-files');
revoke execute on function public.consume_transfer(text) from public,anon,authenticated;
revoke execute on function public.create_transfer(text,text,text,text,timestamptz) from public,anon,authenticated;
do $$
begin
 if not exists (select 1 from file_ops.maintenance where firebase_uid is not null) then
   raise exception 'Retention identity has not been provisioned';
 end if;
end $$;
update file_ops.maintenance set enabled=true where singleton;
select cron.schedule('file-note-retention', '*/15 * * * *', $job$select file_ops.dispatch('run')$job$);
notify pgrst,'reload schema';
