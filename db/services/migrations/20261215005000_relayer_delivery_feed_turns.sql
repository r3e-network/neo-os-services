-- Give each eligible TestNet pair a turn after an unsuccessful plan. The
-- existing account lock serializes claims and the generation still fences
-- completion. A worker crash must have the same effect as a failed attempt.
-- No new RPC, grants, job status, network calls or price-baseline writes.
begin;

alter table public.morpheus_delivery_lane_turns
  add column feed_rotation jsonb not null default '{}';

create function neoos_relayer_private.feed_plan_turn() returns trigger
language plpgsql security invoker set search_path='' as $$
declare
  previous jsonb;
  failures bigint;
begin
  if new.status='completed' then
    -- A HALT or unsigned no-update clears only this job's pending marker.
    -- Keep the counter across successes: otherwise two failing symbols
    -- could repeatedly monopolize the first fallback position.
    update public.morpheus_delivery_lane_turns
       set feed_rotation=feed_rotation #- array[new.contract,'pending']
     where network=new.network and chain=new.chain
       and account_scope=new.account_scope and kind='feed'
       and feed_rotation->new.contract->>'pending'=new.job_key;
    return new;
  end if;

  -- Only a fresh planning claim can spend a turn. Resuming prepared or
  -- signed bytes, renewing, enqueueing and losing a claim do not enter here.
  select feed_rotation->new.contract into previous
    from public.morpheus_delivery_lane_turns
   where network=new.network and chain=new.chain
     and account_scope=new.account_scope and kind='feed'
   for update;
  failures:=coalesce((previous->>'failures')::bigint,0);
  new.journal:=new.journal-'feed_retry_turn';
  if previous ? 'pending' then
    failures:=failures+1;
    new.journal:=new.journal||jsonb_build_object('feed_retry_turn',failures);
  end if;

  insert into public.morpheus_delivery_lane_turns as lane
    (network,chain,account_scope,kind,last_claim_at,feed_rotation)
    values(new.network,new.chain,new.account_scope,'feed',new.updated_at,
      jsonb_build_object(new.contract,jsonb_build_object('failures',failures,'pending',new.job_key)))
    on conflict(network,chain,account_scope,kind)
      do update set feed_rotation=lane.feed_rotation||excluded.feed_rotation;
  return new;
end $$;

revoke all on function neoos_relayer_private.feed_plan_turn() from public,anon,authenticated;

create trigger morpheus_delivery_feed_plan_turn
  before update of status,attempts on public.morpheus_delivery_jobs
  for each row when (
    new.network='testnet' and new.chain='neo_n3' and new.kind='feed'
    and ((new.status='processing' and new.attempts>old.attempts
           and not (new.journal ?| array['prepared','signed']))
      or (new.status='completed' and old.status<>'completed'))
  ) execute function neoos_relayer_private.feed_plan_turn();

commit;
