// 팔로잉 피드로 새 글을 감시합니다. (작업 스케줄러가 15분마다 실행할 파일)
//
// 1) 관리자 화면에서 승인된 매장 신청이 있으면 매장 추가 (팔로우 → 첫 수집)
// 2) 팔로잉 피드 한 페이지만 열어서 매장들의 새 글이 있는지 확인
// 3) 새 글이 있는 매장만 매장 페이지를 열어 정확히 수집·분류·저장 (피드에서 본 그 매장 글도 함께 저장)
// 4) 피드에서 놓쳤을 수 있으니, 오래 수집하지 않은 매장 1곳은 매번 직접 확인
//
// 사용법
//   npm run watch            한국 시각 9시~24시에만 동작
//   npm run watch -- --now   시간 상관없이 바로 실행 (시험용)
//   --hidden                 브라우저 창 없이 실행 (작업 스케줄러용)
import { db } from './db.mjs'
import { openBrowser, fetchAccount, fetchFollowingFeed, postOwner, LoginRequiredError, NoPostsError } from './instagram.mjs'
import { loadConfig, savePosts, saveProfile, markCrawled } from './store.mjs'
import { syncNaver } from './naver-sync.mjs'
import { notifyAdmin } from './notify.mjs'
import { addShop } from './add-shop.mjs'
import { reviewRequest, basicCheck, autoAddedToday, AUTO_ADD_PER_DAY, FOLLOWED_NOTE } from './review-request.mjs'
import { openNaverBrowser } from './naver.mjs'
import { log } from './log.mjs'
import { NETWORK_ERR, retryNetwork, shortError } from './retry.mjs'
import { cleanupRecords, deleteExpiredPosts, loadDeletedCodes, summarize } from './cleanup.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { PROFILE_DIR } from './profile.mjs'
import { fetchFollowing, fetchRecentFollowing, deleteShop } from './following.mjs'
import { startGuard } from './run-guard.mjs'
import { isGoodsCaption } from './classify.mjs'

// 언팔한 매장 정리: 하루 한 번 메인 계정 팔로잉 목록을 읽어, 목록에 없는 매장은 삭제
// 잘못 읽었을 때 한꺼번에 지우지 않도록: 목록이 너무 적거나 지울 매장이 많으면 지우지 않고 알림만
const UNFOLLOW_STATE = path.join(path.dirname(PROFILE_DIR), 'unfollow-state.json')
const UNFOLLOW_MIN_LIST = 50 // 팔로잉 목록이 이보다 적으면 잘못 읽은 것으로 봄
const UNFOLLOW_MAX_DELETE = 5 // 한 번에 이보다 많이 지워야 하면 지우지 않고 알림
const todayKST = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' })

// 거절한 계정 기억: 팔로우 중이어도 매장 신청에 다시 넣지 않음
//   - 관리자가 거절 (관리자 화면·슬랙 = result 가 "거절:"로 시작)
//   - 팔로우한 계정 신청이 자동 거절 (안 그러면 팔로우 중이라 실행마다 다시 들어와 거절되기를 반복)
// 크롤러가 넣은 신청은 거절되면 바로 지워지므로 이 파일에 따로 기억. 다시 넣고 싶으면 이 파일에서 이름을 지우면 됨
const REJECTED_STATE = path.join(path.dirname(PROFILE_DIR), 'rejected-followed.json')
const readRejected = () => {
  try {
    return new Set(JSON.parse(fs.readFileSync(REJECTED_STATE, 'utf8')))
  } catch {
    return new Set()
  }
}
const rejectedByAdmin = readRejected()
const blocksRequeue = (r) => r.status === 'rejected' && (String(r.result ?? '').startsWith('거절:') || r.note === FOLLOWED_NOTE)
// 관리자가 승인했는데 아직 자동 거절 규칙으로 다시 확인하지 않은 신청
// (자동 승인은 확인한 시각 = 승인 시각, 관리자 승인은 승인 시각이 더 늦음)
const needsRecheck = (r) => r.status === 'approved' && !(r.auto_checked_at && new Date(r.auto_checked_at) >= new Date(r.reviewed_at ?? 0))
function rememberRejected(usernames) {
  const before = rejectedByAdmin.size
  for (const u of usernames) rejectedByAdmin.add(u)
  if (rejectedByAdmin.size !== before) fs.writeFileSync(REJECTED_STATE, JSON.stringify([...rejectedByAdmin].sort(), null, 1), 'utf8')
}

// 지난번 피드 확인 시각: 이번엔 그 시각(10분 여유)까지 피드를 내려 실행 사이 글을 빠짐없이 봄
const FEED_STATE = path.join(path.dirname(PROFILE_DIR), 'feed-state.json')
const FEED_MARGIN_MS = 10 * 60_000
const readFeedState = () => {
  try {
    return JSON.parse(fs.readFileSync(FEED_STATE, 'utf8'))
  } catch {
    return {}
  }
}

// 이번 실행에서 매장 페이지 수집에 실패한 매장: 다음 실행에서 피드와 상관없이 한 번 더 확인
// (실패하면 다음 피드에선 이미 지나간 글이라 새 글로 안 잡혀, 하루 1번 정기 확인까지 빠져 있게 됨 — 2026-12-08)
const RETRY_STATE = path.join(path.dirname(PROFILE_DIR), 'retry-shops.json')
const RETRY_MAX = 3 // 연속 실패가 이만큼이면 더 다시 보지 않음 (정기 확인에 맡김)
const readRetry = () => {
  try {
    return JSON.parse(fs.readFileSync(RETRY_STATE, 'utf8'))
  } catch {
    return {}
  }
}

const ACTIVE_HOURS = [9, 24] // 한국 시각
const SAFETY_HOURS = 24 // 이 시간 넘게 직접 확인하지 않은 매장은 피드와 별개로 확인
const START_JITTER_MS = 90_000 // 매번 정각에 접속하지 않도록 0~1.5분 무작위 대기

const args = process.argv.slice(2)
const now = args.includes('--now')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 실행 지킴이 (run-guard.mjs): 10분 넘게 진행이 없으면 브라우저를 닫고 종료, 이전 실행이 진행 중이면 겹치지 않게 건너뜀
let openedContext = null // 멈췄을 때 닫을 브라우저
const guard = startGuard({
  stall: async (idle) => {
    const giveUp = (p) => Promise.race([p, sleep(10_000)]).catch(() => {}) // 정리도 굳을 수 있으므로 10초까지만
    await giveUp(log(`✗ ${Math.round(idle / 60_000)}분 넘게 진행이 없어 이번 실행을 멈춤 (다음 실행이 이어서 확인)`, { level: 'error' }))
    await giveUp(openedContext?.close())
  },
})
if (guard.skip) process.exit(0)
if (guard.note) await log(guard.note, { level: 'warn' })

const pause = () => sleep(20_000 + Math.random() * 40_000) // 페이지 사이 20~60초
const koreaHour = () => Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: 'numeric', hour12: false }))

// 0) 오래된 글 삭제: DB만 정리하고 인스타에 접속하지 않으므로 시간과 상관없이 매번 (규칙은 cleanup.mjs)
try {
  // 기록 정리가 거절된 신청을 지우기 전에, 관리자가 거절한 계정을 기억해 둠
  const { data: rej } = await db.from('shop_requests').select('username, status, result, note').eq('status', 'rejected')
  rememberRejected((rej ?? []).filter(blocksRequeue).map((r) => r.username))
  const removed = await deleteExpiredPosts()
  if (removed.length) await log(`🗑 오래된 글 ${removed.length}개 삭제 (${summarize(removed)})`)
  const rec = await cleanupRecords()
  if (rec.logs || rec.records || rec.requests)
    console.log(`기록 정리: 수집 기록 ${rec.logs}줄, 삭제 기록 ${rec.records}개, 처리된 매장 신청 ${rec.requests}건, 스팸 의견 ${rec.spam}건`)
} catch (err) {
  await log(`✗ 오래된 글 삭제 실패: ${err.message}`, { level: 'error' })
}

// 인스타 접속은 정해진 시간에만
if (!now) {
  const hour = koreaHour()
  if (hour < ACTIVE_HOURS[0] || hour >= ACTIVE_HOURS[1]) {
    console.log(`지금은 ${hour}시라 인스타 확인은 쉽니다. (${ACTIVE_HOURS[0]}~${ACTIVE_HOURS[1]}시에만)`)
    process.exit(0)
  }
  await sleep(Math.random() * START_JITTER_MS)
}

const config = await loadConfig()
const active = config.accounts.filter((a) => !a.hidden) // 숨긴 매장은 수집하지 않음
const byUsername = new Map(active.map((a) => [a.username, a]))

// 이미 아는 글 = DB에 있는 글 + 지운 글 (지운 글이 피드에 보여도 "새 글"로 보지 않음)
const { data: recent, error } = await db.from('posts').select('code').order('posted_at', { ascending: false }).limit(500)
if (error) throw new Error(error.message)
const known = new Set([...recent.map((r) => r.code), ...(await loadDeletedCodes())])

const context = await openBrowser()
openedContext = context
let failed = 0
const addedNow = new Set() // 이번 실행에서 추가한 매장 (config 를 실행 처음에 읽어서 아직 목록에 없음)
const alerts = { loginRequired: false, errors: [], added: [], discovered: [], feedSeen: [], feedMissed: [], unfollowed: [], autoRejected: [] } // 알림용
try {
  // 0) 새 매장 신청 자동 검토 (한 번에 1건, 표에 자동 검토 칸이 없으면 건너뜀)
  // 관리자가 팔로우한 계정은 바로 넣도록 한 번에 5건까지, 그 밖의 신청은 1건
  const { data: unchecked } = await db
    .from('shop_requests')
    .select('*')
    .eq('status', 'pending')
    .is('auto_checked_at', null)
    .order('created_at')
    .limit(20)
  const followedReqs = (unchecked ?? []).filter((r) => r.note === FOLLOWED_NOTE).slice(0, 5)
  const toReview = followedReqs.length ? followedReqs : (unchecked ?? []).slice(0, 1)
  // 관리자가 승인한 신청 중 아직 다시 확인하지 않은 것 (한 번에 5건)
  const { data: approvedNow } = await db.from('shop_requests').select('*').eq('status', 'approved').order('created_at')
  const toRecheck = (approvedNow ?? []).filter(needsRecheck).slice(0, 5)
  // 검토는 검색용 계정으로 (부계정은 피드 읽기·팔로우만). 검색용 계정 로그인이 없으면 검토만 건너뜀
  let searchCtx = null
  if (toReview?.length || toRecheck.length) {
    try {
      searchCtx = await openBrowser({ search: true })
      const cookies = await searchCtx.cookies('https://www.instagram.com')
      if (!cookies.some((c) => c.name === 'sessionid' && c.value)) throw new LoginRequiredError()
    } catch (err) {
      await searchCtx?.close().catch(() => {})
      searchCtx = null
      alerts.searchLoginRequired = true
      await log(`⚠ 검색용 계정 로그인 필요 → 매장 신청 자동 검토 건너뜀 (npm run login:search)`, { level: 'warn' })
    }
  }
  for (const req of searchCtx ? toReview : []) {
    const stamp = new Date().toISOString()
    try {
      const naver = await openNaverBrowser()
      let r
      try {
        const opts = {
          registered: new Set(config.accounts.map((a) => a.username)),
          canAutoAdd: (await autoAddedToday()) < AUTO_ADD_PER_DAY,
          knownBranches: config.accounts.flatMap((a) => a.branches),
        }
        r = await retryNetwork(`매장 신청 검토 @${req.username}`, () => reviewRequest(searchCtx, naver.context, req, opts))
      } finally {
        await naver.browser.close()
      }
      const base = { auto_checked_at: stamp, auto_note: r.note.slice(0, 500) }
      const row =
        r.decision === 'approve'
          ? { ...base, status: 'approved', auto_approved: true, reviewed_at: stamp, display_name: r.displayName, region: r.region, account_type: r.accountType ?? '굿즈샵', naver_place_id: r.naverPlaceId }
          : r.decision === 'reject'
            ? { ...base, status: 'rejected', reviewed_at: stamp, result: `자동 거절: ${r.note}`.slice(0, 500) }
            : { ...base, naver_place_id: r.naverPlaceId, account_type: req.account_type ?? r.accountType, display_name: r.displayName ?? req.display_name, region: r.region ?? req.region }
      const u = await db.from('shop_requests').update(row).eq('id', req.id)
      if (u.error) throw new Error(u.error.message)
      // 직접 팔로우한 계정이 거절되면 바로 슬랙 알림 (일반 신청 거절은 아침 요약만)
      if (r.decision === 'reject' && req.note === FOLLOWED_NOTE) alerts.autoRejected.push({ username: req.username, why: '직접 팔로우', note: r.note })
      const label = { approve: '자동 승인', reject: '자동 거절', manual: '관리자 확인 필요' }[r.decision]
      await log(`🔎 매장 신청 @${req.username} ${label}: ${r.note}`, { account: req.username })
    } catch (err) {
      // 검색용 계정 로그인이 풀린 것 (부계정 문제 아님) → 검토만 멈추고 수집은 계속
      if (err instanceof LoginRequiredError) {
        alerts.searchLoginRequired = true
        await log(`⚠ 검색용 계정 로그인 풀림 → 매장 신청 자동 검토 멈춤 (npm run login:search)`, { level: 'warn' })
        continue
      }
      // 인터넷 문제면 검토한 것으로 치지 않고 다음 실행 때 다시 검토
      if (!NETWORK_ERR.test(String(err?.message))) {
        await db.from('shop_requests').update({ auto_checked_at: stamp, auto_note: `자동 검토 실패: ${shortError(err)}`.slice(0, 500) }).eq('id', req.id)
      }
      await log(`✗ 매장 신청 자동 검토 실패 @${req.username}: ${shortError(err)}`, { level: 'error', account: req.username })
    }
    await pause()
  }

  // 0-2) 관리자가 승인한 신청도 추가 전에 자동 거절 규칙을 한 번 더 확인 (2026-12-02 사용자 결정)
  // 규칙에 걸리면 거절(사유 적음), 게시물을 못 읽는 등 애매하면 대기로 되돌림, 통과하면 그대로 추가
  for (const req of searchCtx ? toRecheck : []) {
    const stamp = new Date().toISOString()
    try {
      const registered = new Set(config.accounts.map((a) => a.username))
      const b = await retryNetwork(`승인한 매장 확인 @${req.username}`, () => basicCheck(searchCtx, req, registered))
      const base = { auto_checked_at: stamp, auto_note: `${b.note} · 관리자 승인 후 확인`.slice(0, 500) }
      const row =
        b.decision === 'reject'
          ? { ...base, status: 'rejected', reviewed_at: stamp, result: `자동 거절: ${b.note} (관리자 승인 후 확인)`.slice(0, 500) }
          : b.decision === 'manual'
            ? { ...base, status: 'pending', result: null }
            : base
      const u = await db.from('shop_requests').update(row).eq('id', req.id)
      if (u.error) throw new Error(u.error.message)
      if (b.decision === 'reject') alerts.autoRejected.push({ username: req.username, why: '관리자 승인', note: b.note })
      const label = { reject: '자동 거절', manual: '대기로 되돌림', ok: '확인 통과' }[b.decision]
      await log(`🔎 승인한 매장 신청 @${req.username} ${label}: ${b.note}`, { account: req.username })
    } catch (err) {
      if (err instanceof LoginRequiredError) {
        alerts.searchLoginRequired = true
        await log(`⚠ 검색용 계정 로그인 풀림 → 승인한 매장 확인 멈춤 (npm run login:search)`, { level: 'warn' })
        break
      }
      // 인터넷 문제면 다음 실행 때 다시. 그 밖의 오류는 대기로 되돌려 관리자가 다시 보게 함
      if (!NETWORK_ERR.test(String(err?.message))) {
        await db.from('shop_requests').update({ status: 'pending', auto_checked_at: stamp, auto_note: `승인 후 확인 실패: ${shortError(err)}`.slice(0, 500) }).eq('id', req.id)
      }
      await log(`✗ 승인한 매장 확인 실패 @${req.username}: ${shortError(err)}`, { level: 'error', account: req.username })
    }
    await pause()
  }
  await searchCtx?.close().catch(() => {})

  // 1) 승인된 매장 추가 (관리자 승인 + 자동 승인). 관리자 승인은 0-2 확인을 통과한 것만
  const { data: approved } = await db.from('shop_requests').select('*').eq('status', 'approved').order('created_at')
  for (const req of (approved ?? []).filter((r) => !needsRecheck(r))) {
    try {
      if (config.accounts.some((a) => a.username === req.username)) throw new Error('이미 등록된 매장입니다.')
      const r = await retryNetwork(`매장 추가 @${req.username}`, () =>
        addShop(
          context,
          { username: req.username, displayName: req.display_name, region: req.region, accountType: req.account_type, naverPlaceId: req.naver_place_id, goodsOnly: req.goods_only === true },
          config.works,
        ),
      )
      const msg = `${r.account.displayName} 추가 완료: 글 ${r.total}개, 사진 ${r.imagesUploaded}장${r.followed === 'failed' ? ' (⚠ 팔로우 실패: 부계정으로 직접 팔로우 필요)' : ''}`
      // 매장 목록에 들어갔으니 신청은 바로 지움 (추가 기록은 수집 기록의 "🏪 … 추가 완료"로 남음)
      const del = await db.from('shop_requests').delete().eq('id', req.id)
      if (del.error) await db.from('shop_requests').update({ status: 'done', result: msg }).eq('id', req.id) // 못 지우면 완료 표시 (30일 뒤 정리)
      await log(`🏪 ${msg}`, { account: req.username })
      alerts.added.push(r.account.displayName)
      addedNow.add(req.username)
    } catch (err) {
      if (err instanceof LoginRequiredError) throw err
      // 인터넷 문제면 승인 상태 그대로 두고 다음 실행 때 다시 추가
      if (!NETWORK_ERR.test(String(err?.message))) {
        await db.from('shop_requests').update({ status: 'failed', result: shortError(err) }).eq('id', req.id)
      }
      await log(`✗ 매장 추가 실패 @${req.username}: ${shortError(err)}`, { level: 'error', account: req.username })
      alerts.errors.push(`매장 추가 실패 @${req.username}: ${shortError(err)}`)
    }
    await pause()
  }

  // 2) 팔로잉 피드
  const feedStartedAt = Date.now()
  const lastFeedAt = readFeedState().lastAt ?? null
  const feed = await retryNetwork('피드 확인', () => fetchFollowingFeed(context, known, { stopBefore: lastFeedAt ? lastFeedAt - FEED_MARGIN_MS : null }))
  if (!feed.complete && lastFeedAt) {
    const oldest = feed.map((p) => p.postedAt).sort()[0]
    const fmt = (t) => new Date(t).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })
    const msg = `피드를 끝까지 내려도 지난번 확인 시각까지 못 닿음 → ${fmt(lastFeedAt)} ~ ${oldest ? fmt(oldest) : '?'} 사이 글이 빠졌을 수 있음`
    await log(`⚠ ${msg}`, { level: 'warn' })
    alerts.errors.push(msg)
  }
  fs.writeFileSync(FEED_STATE, JSON.stringify({ lastAt: feedStartedAt }), 'utf8') // 못 닿았어도 다음번은 여기서부터 (빠진 구간은 위 알림으로)
  // 본문 없는 글(사진·릴스만)도 새 글로 침 → 기타로 게시
  // '굿즈 글만 받기' 매장의 굿즈 아닌 글은 저장하지 않으니 새 글로도 치지 않음 (괜히 매장을 다시 열지 않게)
  const fresh = feed.filter((p) => byUsername.has(p.owner) && !known.has(p.code) && (!byUsername.get(p.owner).goodsOnly || isGoodsCaption(p.caption)))
  const targets = [...new Set(fresh.map((p) => p.owner))]
  await log(
    `피드 확인: 글 ${feed.length}개 중 새 글 ${fresh.length}개` +
      (targets.length ? ` (${targets.map((u) => byUsername.get(u).displayName).join(', ')})` : ''),
  )
  await checkFollows(feed).catch((e) => log(`✗ 팔로우 확인 실패: ${shortError(e)}`, { level: 'error' }))
  // 새로 팔로우한 계정은 글을 안 올려도 바로 넣음 (팔로잉 목록 요청 1번)
  try {
    const followingNow = await fetchRecentFollowing(context)
    const registered = new Set(config.accounts.map((a) => a.username))
    await queueFollowed(followingNow.filter((u) => !registered.has(u)))
  } catch (err) {
    if (err instanceof LoginRequiredError) throw err
    await log(`✗ 팔로잉 목록 확인 실패: ${shortError(err)}`, { level: 'error' })
  }

  // 4) 오래 확인하지 않은 매장 1곳 추가
  const stale = active
    .filter((a) => !targets.includes(a.username))
    .filter((a) => !a.lastCrawledAt || Date.now() - new Date(a.lastCrawledAt).getTime() > SAFETY_HOURS * 3600_000)
    .sort((a, b) => (a.lastCrawledAt ?? '').localeCompare(b.lastCrawledAt ?? ''))[0]
  if (stale) targets.push(stale.username)
  // 지난 실행에서 실패한 매장 다시 확인
  const retryPrev = readRetry()
  const retryNow = {} // 이번에도 실패한 매장 → 다음 실행으로 (실패 횟수)
  const retried = Object.keys(retryPrev).filter((u) => byUsername.has(u) && !targets.includes(u))
  targets.push(...retried)

  // 3) 매장 페이지에서 정확히 수집
  for (const username of targets) {
    const account = byUsername.get(username)
    const feedPosts = feed.filter((p) => p.owner === username)
    await pause()
    try {
      const page = await retryNetwork(account.displayName, () => fetchAccount(context, username))
      // 매장 페이지는 최근 12개까지만 보이므로, 피드에서 본 이 매장 글도 함께 저장 (한꺼번에 많이 올려도 빠지지 않게)
      const codes = new Set(page.map((p) => p.code))
      const fromFeed = feedPosts.filter((p) => !codes.has(p.code))
      const posts = [...page, ...fromFeed]
      const r = await savePosts(account, posts, config.works)
      await saveProfile(username, page.profile).catch(() => {}) // 프로필 저장 실패는 수집을 멈추지 않음
      await markCrawled(username)
      const why = stale?.username === username ? ' (정기 확인)' : retried.includes(username) ? ' (지난번 실패 다시 확인)' : ''
      await log(`✓ ${account.displayName}${why}: 새 글 ${r.added}개, 바뀐 글 ${r.updated}개, 사진 ${r.imagesUploaded}장`, { account: username })
    } catch (err) {
      if (err instanceof LoginRequiredError) throw err
      failed++
      const tries = (retryPrev[username] ?? 0) + 1
      if (tries < RETRY_MAX) retryNow[username] = tries
      // 매장 페이지는 못 읽었어도, 피드에서 본 이 매장 새 글은 저장 (빠지지 않게)
      let saved = ''
      let saveFailed = false
      const unseen = feedPosts.filter((p) => !known.has(p.code))
      if (unseen.length) {
        try {
          const r = await savePosts(account, unseen, config.works)
          saved = ` → 피드에서 본 새 글 ${r.added}개는 저장`
        } catch (e) {
          saveFailed = true
          saved = ` → 피드 글 저장도 실패 (${shortError(e)})`
        }
      }
      const next = tries < RETRY_MAX ? ', 다음 실행에서 다시 확인' : ''
      await log(`✗ ${account.displayName}: ${shortError(err)}${saved}${next}`, { level: 'error', account: username })
      // 글을 못 찾은 건 대부분 다음 실행에서 풀리므로 RETRY_MAX 번 연속일 때만 알림 (기록에는 매번 남음)
      // 그 밖의 오류나 피드 글 저장 실패는 바로 알림
      if (!(err instanceof NoPostsError) || saveFailed) alerts.errors.push(`${account.displayName}: ${shortError(err)}${saved}${next}`)
      else if (tries >= RETRY_MAX) alerts.errors.push(`${account.displayName}: ${tries}번 연속 ${shortError(err)}${saved}`)
    }
  }
  fs.writeFileSync(RETRY_STATE, JSON.stringify(retryNow), 'utf8')

  // 5) 언팔한 매장 정리 (하루 한 번)
  let unfollowState = {}
  try {
    unfollowState = JSON.parse(fs.readFileSync(UNFOLLOW_STATE, 'utf8'))
  } catch {
    // 처음
  }
  if (unfollowState.date !== todayKST()) {
    try {
      await pause()
      const following = await fetchFollowing(context)
      const { data: shops, error: se } = await db.from('accounts').select('username, display_name')
      if (se) throw new Error(se.message)
      const missing = shops.filter((s) => !following.has(s.username))
      if (following.size < UNFOLLOW_MIN_LIST) {
        throw new Error(`팔로잉 목록이 ${following.size}개만 읽혀서 언팔 매장 정리를 건너뜀`)
      } else if (missing.length > UNFOLLOW_MAX_DELETE) {
        throw new Error(
          `팔로잉 목록에 없는 매장이 ${missing.length}곳이라 지우지 않음 (한 번에 ${UNFOLLOW_MAX_DELETE}곳까지만 자동 삭제): ${missing.map((s) => '@' + s.username).join(', ')}`,
        )
      }
      // 아이디를 바꾼 매장은 팔로잉 목록에서 옛 아이디가 사라짐 → 최근 글 주인을 확인해서, 바뀐 거면 지우지 않고 알림
      // (2026-12-14 onefi_gwangju → onefi_chungjang 이 언팔로 보여 지워질 뻔함)
      const gone = []
      const renamedNew = new Set()
      for (const s of missing) {
        const owner = await renamedTo(context, s.username)
        if (owner === s.username) {
          gone.push(s)
          continue
        }
        if (owner) renamedNew.add(owner)
        const msg = owner
          ? `아이디 변경으로 보임: ${s.display_name} @${s.username} → @${owner} (매장을 지우지 않음, 아이디 바꾸기 필요)`
          : `팔로잉 목록에 없는 매장 ${s.display_name} (@${s.username}): 글 주인을 확인하지 못해 이번엔 지우지 않음`
        await log(`⚠ ${msg}`, { level: 'warn', account: s.username })
        alerts.errors.push(msg)
      }
      // 팔로우 중인데 사이트에 없는 계정 → 매장 신청 (아이디만 바뀐 매장의 새 아이디는 빼고)
      const registered = new Set(shops.map((s) => s.username))
      await queueFollowed([...following].filter((u) => !registered.has(u) && !renamedNew.has(u)))
      for (const s of gone) {
        await deleteShop(s.username)
        await log(`🗑 언팔한 매장 삭제: ${s.display_name} (@${s.username})`, { account: s.username })
        alerts.unfollowed.push(`${s.display_name} (@${s.username})`)
      }
      await log(`팔로잉 목록 확인: ${following.size}개, 언팔한 매장 ${gone.length}곳 삭제`)
    } catch (err) {
      if (err instanceof LoginRequiredError) throw err
      await log(`✗ 언팔 매장 정리: ${shortError(err)}`, { level: 'error' })
      alerts.errors.push(`언팔 매장 정리: ${shortError(err)}`)
    }
    // 실패해도 오늘은 다시 시도하지 않음 (15분마다 팔로잉 목록을 읽지 않도록)
    fs.writeFileSync(UNFOLLOW_STATE, JSON.stringify({ date: todayKST() }), 'utf8')
  }
} catch (err) {
  failed++
  await log(`✗ ${shortError(err)}`, { level: 'error' })
  if (err instanceof LoginRequiredError) alerts.loginRequired = true
  else alerts.errors.push(shortError(err))
} finally {
  await context.close()
}

// 팔로우 확인 (피드만 보고 판단, 메인 계정으로 따로 탐색하지 않음)
// 1) 피드에 사이트에 없는 계정 글 → 관리자가 직접 팔로우한 매장 → 매장 신청(FOLLOWED_NOTE)으로 넣어 자동 추가
// 2) 사이트 매장 글이 피드가 덮은 시간 안에 올라왔는데 피드에 없음 → 팔로우 안 된 것 같음 (notify.mjs 가 2번 연속이면 알림)
// 팔로우 중인데 사이트에 없는 계정 → 매장 신청(FOLLOWED_NOTE)으로 넣음 → 다음 실행들에서 검토(없는 계정·비공개만 거름) 후 추가
// 피드에서 발견한 계정, 하루 한 번 읽는 팔로잉 목록에서 발견한 계정 둘 다 여기로
// 매장의 최근 글(최대 2개)을 열어 지금 글 주인 아이디를 확인. 반환: 아이디 / 확인 못 하면 null
async function renamedTo(context, username) {
  const { data } = await db.from('posts').select('code').eq('account_username', username).order('posted_at', { ascending: false }).limit(2)
  for (const { code } of data ?? []) {
    await pause()
    const owner = await postOwner(context, code).catch((e) => {
      if (e instanceof LoginRequiredError) throw e
      return null
    })
    if (owner) return owner
  }
  return null
}

async function queueFollowed(usernames) {
  const list = [...new Set(usernames)].filter((u) => /^[a-z0-9._]{1,30}$/.test(u) && !addedNow.has(u) && !rejectedByAdmin.has(u))
  if (!list.length) return
  const { data: reqs, error: re } = await db.from('shop_requests').select('id, username, status, note, result').in('username', list)
  if (re) throw new Error(re.message)
  for (const u of list) {
    const mine = (reqs ?? []).filter((r) => r.username === u)
    // 관리자가 거절한 계정 → 팔로우 중이어도 다시 넣지 않음
    if (mine.some(blocksRequeue)) {
      rememberRejected([u])
      continue
    }
    // 이미 넣어 뒀거나, 승인돼서 추가를 기다리는 중
    if (mine.some((r) => r.status === 'approved' || (r.status === 'pending' && r.note === FOLLOWED_NOTE))) continue
    const open = mine.filter((r) => r.status === 'pending' || r.status === 'failed')
    if (open.length) {
      // 네이버로 찾아 둔 신청이 이미 있으면 "팔로우한 계정"으로 바꾸고 다시 검토
      await db.from('shop_requests').update({ note: FOLLOWED_NOTE, status: 'pending', auto_checked_at: null }).in('id', open.map((r) => r.id))
    } else {
      const ins = await db.from('shop_requests').insert({ username: u, note: FOLLOWED_NOTE })
      if (ins.error) throw new Error(ins.error.message)
    }
    await log(`👀 팔로우 중인데 사이트에 없던 계정 @${u} → 매장 신청에 넣음 (자동 추가)`, { account: u })
    alerts.discovered.push(u)
  }
}

async function checkFollows(feed) {
  const owners = [...new Set(feed.map((p) => p.owner).filter(Boolean))]
  const registered = new Set(config.accounts.map((a) => a.username)) // 숨긴 매장 포함
  // 피드 글 주인은 매장 신청에 넣지 않음: 공동 게시물이면 팔로우하지 않은 계정도 피드에 뜸 (2026-12-14 @onefi_geumnam)
  // 실제 팔로잉 목록(실행마다 최근 30개 + 하루 한 번 전체)에 있는 계정만 넣음

  // 2) 피드가 덮은 시간 (가장 오래된 글 ~ 가장 새 글)
  const times = feed.map((p) => p.postedAt).sort()
  if (times.length < 3) return
  const { data: inWindow } = await db
    .from('posts')
    .select('code, account_username, pinned')
    .gte('posted_at', times[0])
    .lte('posted_at', times.at(-1))
  const inFeed = new Set(feed.map((p) => p.code))
  alerts.feedSeen = owners.filter((u) => registered.has(u))
  alerts.feedMissed = [...new Set((inWindow ?? []).filter((p) => !p.pinned && !inFeed.has(p.code) && byUsername.has(p.account_username)).map((p) => p.account_username))].filter(
    (u) => !alerts.feedSeen.includes(u),
  )
  if (alerts.feedMissed.length) await log(`⚠ 피드에 안 나온 매장 글 (팔로우 확인 필요?): ${alerts.feedMissed.map((u) => '@' + u).join(', ')}`, { level: 'warn' })
}

// 지점 정보를 네이버 지도에서 갱신 (일주일 지난 지점만, 한 번에 3곳까지)
try {
  const n = await syncNaver({ limit: 3, log })
  if (n) await log(`📍 네이버 지점 정보 ${n}곳 갱신`)
} catch (err) {
  await log(`✗ 네이버 지점 정보 갱신 실패: ${err.message}`, { level: 'error' })
}

// 관리자에게 카톡 알림 (문제, 새 매장 신청, 검토할 글 등)
await notifyAdmin(alerts, log)
process.exitCode = failed ? 1 : 0
