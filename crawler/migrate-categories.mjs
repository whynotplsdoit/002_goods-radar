// 한 번만 쓰는 정리: 예전 분류 이름을 새 분류로 바꿈
// - 콜라보·팝업 → 행사
// - 이벤트·안내 → 행사 / 안내 (제목·본문 단어로 나눔, classify.mjs eventOrNotice)
// - 행사 글에 상품 종류 채우기 (본문에서 쿠지·가챠·피규어 등을 찾은 것만, 못 찾으면 빈 칸)
// 관리자가 고친 글(manual)도 이름은 바꿈 (분류를 고른 뜻은 그대로: 콜라보·팝업=행사)
// 사용법: node --env-file=.env crawler/migrate-categories.mjs          (바뀔 내용만 보여줌)
//         node --env-file=.env crawler/migrate-categories.mjs --apply  (실제로 저장)
import { db } from './db.mjs'
import { loadConfig } from './store.mjs'
import { eventGoodsType, eventOrNotice } from './classify.mjs'

const apply = process.argv.includes('--apply')
const OLD = ['콜라보·팝업', '이벤트·안내']

const { accounts } = await loadConfig()
const accountOf = new Map(accounts.map((a) => [a.username, a]))

// 예전 분류 글 + 이미 행사인 글(상품 종류 채우기) 전부 (1000개씩 나눠 읽기)
const rows = []
for (let from = 0; ; from += 1000) {
  const { data, error } = await db
    .from('posts')
    .select('code, account_username, caption, pinned, category, goods_type, manual')
    .in('category', [...OLD, '행사'])
    .order('code')
    .range(from, from + 999)
  if (error) throw new Error(`글 읽기: ${error.message}`)
  rows.push(...data)
  if (data.length < 1000) break
}

// 바꿀 값이 같은 글끼리 묶어서 한 번에 저장
const groups = new Map()
const summary = {}
for (const p of rows) {
  const category = p.category === '이벤트·안내' ? eventOrNotice(p.caption, p.pinned) : '행사'
  const account = accountOf.get(p.account_username) ?? { fixedHashtags: [] }
  // 관리자가 이미 상품 종류를 넣어 둔 행사 글은 그대로
  const goods_type =
    category === '행사' ? (p.goods_type?.length ? p.goods_type : eventGoodsType(p.caption, account)) : []
  if (category === p.category && JSON.stringify(goods_type) === JSON.stringify(p.goods_type ?? [])) continue
  const key = JSON.stringify([category, goods_type])
  if (!groups.has(key)) groups.set(key, { category, goods_type, codes: [] })
  groups.get(key).codes.push(p.code)
  const s = `${p.category} → ${category}${goods_type.length ? ` [${goods_type.join(',')}]` : ''}`
  summary[s] = (summary[s] ?? 0) + 1
}

console.log(`대상 ${rows.length}개 중 바뀔 글 ${Object.values(summary).reduce((a, b) => a + b, 0)}개`)
for (const [k, n] of Object.entries(summary).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${n}`)

if (!apply) {
  console.log('\n(미리 보기만 했습니다. 저장하려면 --apply)')
  process.exit(0)
}

for (const g of groups.values()) {
  for (let i = 0; i < g.codes.length; i += 200) {
    const { error } = await db
      .from('posts')
      .update({ category: g.category, goods_type: g.goods_type })
      .in('code', g.codes.slice(i, i + 200))
    if (error) throw new Error(`저장: ${error.message}`)
  }
}
console.log('저장했습니다.')
