-- 24. 매장별 "굿즈 글만 받기" (카페처럼 굿즈도 파는 매장)
-- 켜진 매장은 본문(해시태그 빼고)에 굿즈 관련 단어(치이카와·굿즈·입고·가챠 등)가 있는 글만 저장하고, 카페 메뉴 같은 글은 저장하지 않음
-- 사용법: Supabase 대시보드 → SQL Editor → 이 파일 내용 전체 붙여넣기 → Run (여러 번 실행해도 안전)

alter table public.accounts add column if not exists goods_only boolean not null default false;
alter table public.shop_requests add column if not exists goods_only boolean not null default false;

-- 포르르 건대점(porr_cafe): 카페지만 치이카와 굿즈도 판매 → 굿즈 글만
update public.shop_requests set goods_only = true where username = 'porr_cafe';
update public.accounts set goods_only = true where username = 'porr_cafe';
