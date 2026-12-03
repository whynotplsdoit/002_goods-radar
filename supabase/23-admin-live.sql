-- 관리자 화면 실시간 반영 + 통계를 DB에서 세기
-- 사용법: Supabase 대시보드 → SQL Editor → 이 파일 내용 전체 붙여넣기 → Run (여러 번 실행해도 안전)
--
-- 1. 실시간 알림 켜기: 매장 신청·의견·매장·지점·사용 기록이 바뀌면 열려 있는 관리자 화면이 알아서 다시 불러옴
--    (글 posts·수집 기록 crawl_logs 는 이미 켜져 있음. 표마다 관리자만 읽을 수 있어서 알림도 관리자에게만 감)
-- 2. admin_stats(기간 일수): 통계 탭의 숫자를 DB에서 세어 결과만 돌려줌 (기록이 많아져도 받는 양이 몇 KB)

-- ---------- 1. 실시간 알림 ----------
do $$
declare
  t text;
begin
  foreach t in array array['shop_requests', 'feedback', 'accounts', 'branches', 'events'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- ---------- 2. 통계 ----------
-- 기간: 한국 날짜 기준 (1 = 오늘 0시부터, 7 = 6일 전 0시부터 오늘까지)
-- 순위 목록은 [이름, 횟수] 쌍. 같은 횟수면 최근에 있었던 것 먼저.
-- 이름 바꾸기(기기·탭·필터 이름, 매장 이름)는 화면에서 함
create or replace function public.admin_stats(p_days int)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  today date := (now() at time zone 'Asia/Seoul')::date;
  since timestamptz := ((now() at time zone 'Asia/Seoul')::date - (p_days - 1))::timestamp at time zone 'Asia/Seoul';
  result jsonb;
begin
  -- 관리자 화면 또는 서버 키(크롤러·확인용 스크립트)만
  if not (public.is_admin() or auth.role() = 'service_role') then
    raise exception '관리자만 볼 수 있습니다.';
  end if;

  with ev as (
    select id, created_at, visitor_id, session_id, type, target, meta, device
    from events
    where created_at >= since
  ),
  -- [이름, 횟수] 순위 목록 만들기용
  ranked as (
    select kind, k, n, row_number() over (partition by kind order by n desc, last_at desc) as rn
    from (
      select 'device' as kind, device as k, count(*) as n, max(created_at) as last_at
        from ev where type = 'visit' and coalesce(device, '') <> '' group by device
      union all
      select 'ref', coalesce(meta ->> 'ref', '직접 방문·북마크'), count(*), max(created_at)
        from ev where type = 'visit' and coalesce(meta ->> 'ref', '직접 방문·북마크') <> ''
        group by coalesce(meta ->> 'ref', '직접 방문·북마크')
      union all
      select 'post', target, count(*), max(created_at)
        from ev where type = 'insta_click' and coalesce(target, '') <> '' group by target
      union all
      select 'search', lower(target), count(*), max(created_at)
        from ev where type = 'search' and coalesce(target, '') <> '' group by lower(target)
      union all
      select 'feature', type, count(*), max(created_at)
        from ev where type <> 'visit' group by type
      union all
      select 'tab', target, count(*), max(created_at)
        from ev where type = 'tab' and coalesce(target, '') <> '' group by target
    ) x
  ),
  -- 필터: 즐겨찾기 추가·해제와 "끄기"는 빼고, 종류(target)와 고른 값(value)별로
  filters as (
    select target, meta ->> 'value' as value, count(*) as n, max(created_at) as last_at
    from ev
    where type = 'filter' and target is distinct from 'favorite'
      and (meta -> 'on') is distinct from 'false'::jsonb
    group by target, meta ->> 'value'
  ),
  -- 매장별 관심도
  shop_hits as (
    select u, count(*) filter (where k = 'open') as open, count(*) filter (where k = 'insta') as insta,
           count(*) filter (where k = 'map') as map, count(*) filter (where k = 'phone') as phone,
           max(created_at) as last_at
    from (
      select target as u, 'open' as k, created_at from ev where type = 'shop_open'
      union all select meta ->> 'shop', 'insta', created_at from ev where type = 'insta_click'
      union all select target, 'map', created_at from ev where type = 'map_click'
      union all select target, 'phone', created_at from ev where type = 'phone_click'
    ) x
    where coalesce(u, '') <> ''
    group by u
  ),
  -- 일별 방문자 (고유 방문자 수)
  daily as (
    select d.day, count(distinct ev.visitor_id) as n
    from generate_series((today - (p_days - 1))::timestamp, today::timestamp, interval '1 day') as d(day)
    left join ev on (ev.created_at at time zone 'Asia/Seoul')::date = d.day::date
    group by d.day
  ),
  -- 즐겨찾기 (기간과 상관없이 보관 중인 전체): 방문자마다 매장별 마지막 상태로 "지금 단골" 수, 고른 기간 안의 추가·해제 수
  fav as (
    select id, visitor_id, meta ->> 'value' as u, created_at, (meta -> 'on') is distinct from 'false'::jsonb as on_
    from events
    where type = 'filter' and target = 'favorite' and coalesce(meta ->> 'value', '') <> ''
  ),
  fav_last as (
    select distinct on (visitor_id, u) visitor_id, u, on_
    from fav
    order by visitor_id, u, created_at desc, id desc
  ),
  fav_shop as (
    select u,
           (select count(*) from fav_last l where l.u = s.u and l.on_) as now_n,
           count(*) filter (where created_at >= since and on_) as added,
           count(*) filter (where created_at >= since and not on_) as removed
    from fav s
    group by u
  )
  select jsonb_build_object(
    'visitors', (select count(distinct visitor_id) from ev),
    'sessions', (select count(distinct session_id) from ev where type = 'visit'),
    'events', (select count(*) from ev),
    'daily', (select coalesce(jsonb_agg(jsonb_build_object('day', to_char(day, 'YYYY-MM-DD'), 'value', n) order by day), '[]') from daily),
    'devices', (select coalesce(jsonb_agg(jsonb_build_array(k, n) order by rn), '[]') from ranked where kind = 'device'),
    'refs', (select coalesce(jsonb_agg(jsonb_build_array(k, n) order by rn), '[]') from ranked where kind = 'ref'),
    'posts', (select coalesce(jsonb_agg(jsonb_build_array(k, n) order by rn), '[]') from ranked where kind = 'post' and rn <= 10),
    'searches', (select coalesce(jsonb_agg(jsonb_build_array(k, n) order by rn), '[]') from ranked where kind = 'search' and rn <= 15),
    'features', (select coalesce(jsonb_agg(jsonb_build_array(k, n) order by rn), '[]') from ranked where kind = 'feature'),
    'tabs', (select coalesce(jsonb_agg(jsonb_build_array(k, n) order by rn), '[]') from ranked where kind = 'tab'),
    'filters', (select coalesce(jsonb_agg(jsonb_build_array(target, value, n) order by n desc, last_at desc), '[]') from filters),
    'shops', (select coalesce(jsonb_agg(jsonb_build_object('u', u, 'open', open, 'insta', insta, 'map', map, 'phone', phone,
                'total', open + insta + map + phone) order by open + insta + map + phone desc, last_at desc), '[]') from shop_hits),
    'favs', (select coalesce(jsonb_agg(jsonb_build_object('u', u, 'now', now_n, 'added', added, 'removed', removed)
                order by now_n desc, added desc), '[]') from fav_shop where now_n > 0 or added > 0 or removed > 0)
  ) into result;

  return result;
end;
$$;

revoke all on function public.admin_stats(int) from public, anon;
grant execute on function public.admin_stats(int) to authenticated, service_role;
