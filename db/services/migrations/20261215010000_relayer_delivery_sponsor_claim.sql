-- A sponsor HTTP retry can resume only its own reservation. The generic
-- worker claim chooses any due job and consumes its lease and attempt before
-- returning it, so filtering that result in the caller is too late.
begin;

-- A transition may have taken its job row before lease expiry but not yet
-- committed a signature or renewal. An ordinary MVCC read can still see
-- the expired, unsigned row. Both claim paths must fence expired leases
-- across all kinds before checking account state with a fresh snapshot.
-- Use the same cutoff throughout so a later expiry still counts as active.
-- Never wait for a row while holding the account lock.
create or replace function public.morpheus_delivery_claim(p_network text,p_chain text,p_account text,p_owner text,p_lease_ms bigint,p_kinds text[] default array['request','feed','xcm'])
returns jsonb language plpgsql security invoker set search_path='' as $$
declare j public.morpheus_delivery_jobs; t timestamptz;
begin
  if coalesce(p_owner,'')='' or coalesce(p_lease_ms,0)<1000 or p_lease_ms>300000 then raise exception 'invalid lease'; end if;
  -- Serialize the account decision, including the no-active-owner predicate.
  perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(p_network,p_chain,p_account)::text,42));
  t:=clock_timestamp();
  begin
    perform 1 from public.morpheus_delivery_jobs
      where network=p_network and chain=p_chain and account_scope=p_account
        and status not in ('completed','dead_letter','reconcile_required')
        and lease_until<=t
      for update nowait;
  exception when lock_not_available then
    return null;
  end;
  if exists(select 1 from public.morpheus_delivery_jobs where network=p_network and chain=p_chain and account_scope=p_account
      and lease_until>t and status not in ('completed','dead_letter')) then return null; end if;
  -- An unknown signed transaction reserves its nonce until reconciled, even
  -- when its worker lease expires or its next observation is not due yet.
  if exists(select 1 from public.morpheus_delivery_jobs where network=p_network and chain=p_chain and account_scope=p_account
      and status='reconcile_required') then return null; end if;
  select * into j from public.morpheus_delivery_jobs where network=p_network and chain=p_chain and account_scope=p_account
    and kind=any(p_kinds)
    and status not in ('completed','dead_letter','reconcile_required')
    and next_attempt_at<=t and (lease_until is null or lease_until<=t)
    and (journal ? 'signed' or not exists(select 1 from public.morpheus_delivery_jobs pending
      where pending.network=p_network and pending.chain=p_chain and pending.account_scope=p_account
      and pending.journal ? 'signed' and pending.status not in ('completed','dead_letter')))
    order by (journal ? 'signed') desc,
      (select last_claim_at from public.morpheus_delivery_lane_turns turns where turns.network=p_network and turns.chain=p_chain
        and turns.account_scope=p_account and turns.kind=morpheus_delivery_jobs.kind) asc nulls first,
      next_attempt_at,created_at,job_key for update skip locked limit 1;
  if not found then return null; end if;
  if j.attempts>=j.max_attempts and not(j.journal ? 'signed') then
    update public.morpheus_delivery_jobs set status='dead_letter',lease_owner=null,lease_until=null,updated_at=t,completed_at=t where job_key=j.job_key returning * into j;
    return to_jsonb(j);
  end if;
  update public.morpheus_delivery_jobs set status=case when journal ? 'signed' then 'broadcast_unknown' else 'processing' end,
    generation=generation+1,lease_owner=p_owner,lease_until=t+p_lease_ms*interval '1 millisecond',
    attempts=attempts+case when journal ? 'signed' then 0 else 1 end,updated_at=t
    where job_key=j.job_key returning * into j;
  insert into public.morpheus_delivery_lane_turns(network,chain,account_scope,kind,last_claim_at)
    values(p_network,p_chain,p_account,j.kind,t) on conflict(network,chain,account_scope,kind) do update set last_claim_at=excluded.last_claim_at;
  return to_jsonb(j);
end $$;

create function public.morpheus_delivery_sponsor_claim(
  p_network text, p_account text, p_job text, p_owner text, p_lease_ms bigint)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare j public.morpheus_delivery_jobs; t timestamptz;
begin
  if coalesce(p_owner,'')='' or coalesce(p_lease_ms,0)<1000 or p_lease_ms>300000 then
    raise exception using errcode='22023', message='invalid lease';
  end if;
  -- Serialize with ordinary claims and enqueues on the same N3 account.
  perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(p_network,'neo_n3',p_account)::text,42));
  t:=clock_timestamp();
  begin
    perform 1 from public.morpheus_delivery_jobs
      where network=p_network and chain='neo_n3' and account_scope=p_account
        and status not in ('completed','dead_letter','reconcile_required')
        and lease_until<=t
      for update nowait;
  exception when lock_not_available then
    return null;
  end;
  if exists(select 1 from public.morpheus_delivery_jobs
      where network=p_network and chain='neo_n3' and account_scope=p_account
        and status not in ('completed','dead_letter')
        and (lease_until>t or status='reconcile_required'
             or (job_key<>p_job and journal ? 'signed'))) then
    return null;
  end if;
  select * into j from public.morpheus_delivery_jobs
    where job_key=p_job and network=p_network and chain='neo_n3'
      and account_scope=p_account and kind='sponsor'
      and status not in ('completed','dead_letter','reconcile_required')
      and next_attempt_at<=t and (lease_until is null or lease_until<=t)
    for update skip locked;
  if not found then return null; end if;
  if j.attempts>=j.max_attempts and not(j.journal ? 'signed') then
    update public.morpheus_delivery_jobs set status='dead_letter',lease_owner=null,
      lease_until=null,updated_at=t,completed_at=t where job_key=j.job_key;
    return null;
  end if;
  update public.morpheus_delivery_jobs
    set status=case when journal ? 'signed' then 'broadcast_unknown' else 'processing' end,
        generation=generation+1,lease_owner=p_owner,lease_until=t+p_lease_ms*interval '1 millisecond',
        attempts=attempts+case when journal ? 'signed' then 0 else 1 end,updated_at=t
    where job_key=j.job_key returning * into j;
  insert into public.morpheus_delivery_lane_turns(network,chain,account_scope,kind,last_claim_at)
    values(p_network,'neo_n3',p_account,'sponsor',t)
    on conflict(network,chain,account_scope,kind) do update set last_claim_at=excluded.last_claim_at;
  return to_jsonb(j);
end $$;

revoke all on function public.morpheus_delivery_sponsor_claim(text,text,text,text,bigint) from public;
do $$
declare r text;
begin
  foreach r in array array['anon','authenticated'] loop
    if exists(select 1 from pg_roles where rolname=r) then
      execute format('revoke all on function public.morpheus_delivery_sponsor_claim(text,text,text,text,bigint) from %I',r);
    end if;
  end loop;
end $$;
grant execute on function public.morpheus_delivery_sponsor_claim(text,text,text,text,bigint) to service_role;
commit;
