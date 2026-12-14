-- 25. 원피규어 광주충장로점 인스타 아이디 변경 반영: onefi_gwangju → onefi_chungjang
-- (2026-12-14 확인: 예전 글 주소를 열면 지금 주인이 onefi_chungjang 으로 나옴)
-- 매장·지점·글·삭제 기록·수집 기록의 아이디를 한꺼번에 바꾸고, 자동으로 들어온 onefi_chungjang 매장 신청은 지움
-- 사용법: Supabase 대시보드 → SQL Editor → 이 파일 내용 전체 붙여넣기 → Run (여러 번 실행해도 안전: 이미 바뀌었으면 아무것도 안 함)

do $$
begin
  if not exists (select 1 from public.accounts where username = 'onefi_gwangju') then
    raise notice '이미 바뀌었거나 onefi_gwangju 매장이 없음 → 건너뜀';
    return;
  end if;
  if exists (select 1 from public.accounts where username = 'onefi_chungjang') then
    raise exception 'onefi_chungjang 매장이 이미 따로 있음 → 바꾸지 않음 (확인 필요)';
  end if;

  -- 1) 같은 내용으로 새 아이디 매장 만들기 (모든 칸 그대로, 아이디만 바꿈)
  insert into public.accounts
  select (jsonb_populate_record(null::public.accounts, to_jsonb(a) || '{"username": "onefi_chungjang"}')).*
  from public.accounts a
  where a.username = 'onefi_gwangju';

  -- 2) 딸린 기록을 새 아이디로 옮기기
  update public.branches      set account_username = 'onefi_chungjang' where account_username = 'onefi_gwangju';
  update public.posts         set account_username = 'onefi_chungjang' where account_username = 'onefi_gwangju';
  update public.deleted_posts set account_username = 'onefi_chungjang' where account_username = 'onefi_gwangju';
  update public.crawl_logs    set account_username = 'onefi_chungjang' where account_username = 'onefi_gwangju';

  -- 3) 옛 아이디 매장 지우기 (딸린 지점·글은 이미 옮겨서 함께 지워지는 것 없음)
  delete from public.accounts where username = 'onefi_gwangju';

  -- 4) 자동으로 들어온 신청 정리
  delete from public.shop_requests where username = 'onefi_chungjang';
end $$;

-- 확인: onefi_chungjang 글 수 (139개 안팎), onefi_gwangju 는 0
select
  (select count(*) from public.posts where account_username = 'onefi_chungjang') as 새_아이디_글,
  (select count(*) from public.posts where account_username = 'onefi_gwangju')   as 옛_아이디_글,
  (select count(*) from public.branches where account_username = 'onefi_chungjang') as 새_아이디_지점;
