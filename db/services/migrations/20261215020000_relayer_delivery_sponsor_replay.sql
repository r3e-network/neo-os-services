-- Preserve the existing reservation signature, grants and budget rules.
-- Apply after 20261012120000_relayer_delivery_sponsor.sql.
begin;

create or replace function public.morpheus_delivery_sponsor_reserve(p_network text,p_principal uuid,
  p_idempotency_key text,p_contract text,p_account text,p_intent jsonb,p_fee_ceiling_units bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare i public.morpheus_sponsor_intents; d date; request_id text; k text;
begin
  if p_network is null or p_network not in ('mainnet','testnet') or p_principal is null
    or p_idempotency_key is null or btrim(p_idempotency_key) = '' or length(p_idempotency_key) > 128
    or p_contract is null or lower(p_contract) !~ '^0x[0-9a-f]{40}$'
    or p_account is null or btrim(p_account) = '' or p_account <> btrim(p_account)
    or jsonb_typeof(p_intent) is distinct from 'object'
    or p_fee_ceiling_units is null or p_fee_ceiling_units not between 1 and 20000000 then
    raise exception using errcode='22023', message='invalid sponsor reservation';
  end if;
  -- Committed intents are immutable. Replays and conflicts can use
  -- their existing identity without waiting behind unrelated admissions.
  select * into i from public.morpheus_sponsor_intents
    where network=p_network and principal=p_principal and idempotency_key=p_idempotency_key;
  if not found then
    -- Only writers need the network lock. Another admission may have
    -- committed while we waited, so recheck before touching any budget.
    perform pg_advisory_xact_lock(hashtextextended(p_network,91091));
    select * into i from public.morpheus_sponsor_intents
      where network=p_network and principal=p_principal and idempotency_key=p_idempotency_key;
  end if;
  if found then
    if i.contract is distinct from lower(p_contract) or i.account_scope is distinct from p_account
      or i.intent is distinct from p_intent or i.fee_ceiling_units is distinct from p_fee_ceiling_units then
      raise exception using errcode='22023', message='sponsor idempotency conflict';
    end if;
    return public.morpheus_delivery_lookup(i.job_key);
  end if;
  d := (clock_timestamp() at time zone 'UTC')::date;
  insert into public.morpheus_sponsor_global_budgets(network,budget_day,reserved_fee_units)
    values(p_network,d,p_fee_ceiling_units)
    on conflict(network,budget_day) do update
      set reserved_fee_units=public.morpheus_sponsor_global_budgets.reserved_fee_units+excluded.reserved_fee_units
      where public.morpheus_sponsor_global_budgets.reserved_fee_units <= 500000000-excluded.reserved_fee_units;
  if not found then raise exception 'sponsor global budget exceeded'; end if;
  insert into public.morpheus_sponsor_lifetime_budgets(network,principal,reserved_fee_units)
    values(p_network,p_principal,p_fee_ceiling_units)
    on conflict(network,principal) do update
      set reserved_fee_units=public.morpheus_sponsor_lifetime_budgets.reserved_fee_units+excluded.reserved_fee_units
      where public.morpheus_sponsor_lifetime_budgets.reserved_fee_units <= 20000000-excluded.reserved_fee_units;
  if not found then raise exception 'sponsor lifetime budget exceeded'; end if;
  insert into public.morpheus_sponsor_daily_budgets(network,principal,budget_day,reserved_actions)
    values(p_network,p_principal,d,1)
    on conflict(network,principal,budget_day) do update
      set reserved_actions=public.morpheus_sponsor_daily_budgets.reserved_actions+1
      where public.morpheus_sponsor_daily_budgets.reserved_actions < 10;
  if not found then raise exception 'sponsor daily action budget exceeded'; end if;
  request_id := '0x' || encode(sha256(convert_to(jsonb_build_array(p_network,p_principal,p_idempotency_key)::text,'UTF8')),'hex');
  k := jsonb_build_array(p_network,'neo_n3',lower(p_contract),'sponsor',request_id)::text;
  insert into public.morpheus_sponsor_intents(job_key,network,principal,idempotency_key,contract,account_scope,intent,fee_ceiling_units,budget_day)
    values(k,p_network,p_principal,p_idempotency_key,lower(p_contract),p_account,p_intent,p_fee_ceiling_units,d);
  return public.morpheus_delivery_enqueue(p_network,'neo_n3',p_contract,request_id,p_account,
    jsonb_build_object('kind','sponsor','requestId',request_id,'payload',p_intent));
end $$;

commit;
