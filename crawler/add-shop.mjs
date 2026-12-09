// 매장 추가: 계정 확인 → 부계정 팔로우 → 첫 수집 → DB에 매장 추가
// 관리자 화면에서 승인된 신청(watch.mjs)과 명령(shops.mjs)에서 함께 씁니다.
import { fetchAccount, followAccount, unfollowAccount, LoginRequiredError } from './instagram.mjs'
import { addAccount, savePosts, saveProfile, markCrawled } from './store.mjs'
import { db } from './db.mjs'

// 최근 글의 절반 이상에 붙는 해시태그 = 매장이 늘 붙이는 고정 해시태그
export function detectFixedHashtags(posts) {
  if (posts.length < 3) return []
  const counts = new Map()
  for (const p of posts) {
    for (const tag of new Set([...(p.caption ?? '').matchAll(/#([^\s#]+)/g)].map((m) => m[1]))) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return [...counts].filter(([, n]) => n >= Math.ceil(posts.length / 2)).map(([t]) => t)
}

// 반환: { account, followed, total, imagesUploaded }
// naverPlaceId 가 있으면 지점에 연결 → 같은 실행 끝의 네이버 갱신에서 주소·영업시간·좌표를 채움
// follow: false 면 팔로우하지 않고 첫 수집만 (관리자가 휴대폰으로 직접 팔로우할 때. 팔로우 전에는 새 글이 안 들어옴)
export async function addShop(context, { username, displayName, region, accountType, intervalHours, naverPlaceId, goodsOnly = false, follow = true }, works) {
  const { fullName: followName, followed } = follow ? await followAccount(context, username) : { fullName: null, followed: 'skipped' }
  let posts
  try {
    posts = await fetchAccount(context, username)
  } catch (err) {
    // 글을 못 읽어 추가 실패 → 방금 한 팔로우를 되돌림
    // (팔로우가 남으면 "관리자가 팔로우한 매장"으로 보고 매장 신청에 계속 다시 넣음)
    if (followed === 'new' && !(err instanceof LoginRequiredError)) {
      const u = await unfollowAccount(context, username).catch(() => 'failed')
      err.message += u === 'unfollowed' ? ' (팔로우 취소함)' : ' (⚠ 팔로우 취소 실패: 메인 계정에서 직접 언팔 필요)'
    }
    throw err
  }
  const fullName = followName ?? posts.profile?.fullName ?? null
  const account = {
    username,
    displayName: displayName || fullName || username,
    accountType: accountType || '굿즈샵',
    goodsOnly,
    fixedHashtags: detectFixedHashtags(posts),
    crawlIntervalHours: intervalHours ?? 6,
    branches: [{ name: region ? `${region}점` : '매장', aliases: [], region: region || null, address: null }],
  }
  await addAccount(account)
  if (naverPlaceId) {
    await db.from('branches').update({ naver_place_id: naverPlaceId, naver_updated_at: null }).eq('account_username', username)
  }
  const r =await savePosts(account, posts, works)
  await saveProfile(username, posts.profile).catch(() => {})
  await markCrawled(username)
  return { account, followed, total: r.total, imagesUploaded: r.imagesUploaded }
}
