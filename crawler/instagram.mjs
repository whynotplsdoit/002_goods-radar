// 인스타그램에서 매장 게시물을 가져옵니다.
// 로그인된 브라우저 프로필로 계정 페이지를 열고, 페이지가 스스로 받아오는 데이터(JSON) 중에서 게시물을 골라냅니다.
import { chromium } from 'playwright'
import { PROFILE_DIR, SEARCH_PROFILE_DIR } from './profile.mjs'
import { pageState, recordPageFail } from './page-fail.mjs'

// 매장 페이지를 읽었는데 글이 하나도 없음 (대부분 일시적이라 다음 실행에서 풀림)
export class NoPostsError extends Error {
  constructor() {
    super('게시물을 찾지 못했습니다.')
  }
}

export class LoginRequiredError extends Error {
  constructor() {
    super('인스타그램 로그인이 풀려 있습니다. npm run login 으로 다시 로그인하세요.')
  }
}

// --hidden 을 붙이면 창 없이 실행 (작업 스케줄러용)
// search: true 면 검색용 계정 프로필 (보기만 하는 일)
export async function openBrowser({ headless = process.argv.includes('--hidden'), search = false } = {}) {
  return chromium.launchPersistentContext(search ? SEARCH_PROFILE_DIR : PROFILE_DIR, {
    headless,
    viewport: { width: 1100, height: 900 },
    locale: 'ko-KR',
  })
}

// JSON 안을 전부 뒤져서 "게시물처럼 생긴" 객체(code + taken_at)를 찾습니다.
function collectPosts(value, found) {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const v of value) collectPosts(v, found)
    return
  }
  if (typeof value.code === 'string' && typeof value.taken_at === 'number') {
    found.set(value.code, value)
  }
  for (const v of Object.values(value)) collectPosts(v, found)
}

// 사진 후보 중 가로 480px 이상인 것 중 가장 작은 것 (저장 용량 절약)
function pickImage(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null
  const sorted = [...candidates].sort((a, b) => (a.width ?? 0) - (b.width ?? 0))
  return (sorted.find((c) => (c.width ?? 0) >= 480) ?? sorted[sorted.length - 1]).url
}

function toPost(node) {
  return {
    code: node.code,
    url: `https://www.instagram.com/p/${node.code}/`,
    postedAt: new Date(node.taken_at * 1000).toISOString(),
    pinned: Array.isArray(node.timeline_pinned_user_ids) && node.timeline_pinned_user_ids.length > 0,
    type: node.media_type === 2 ? '동영상' : node.media_type === 8 ? '여러 장' : '사진',
    owner: node.user?.username ?? node.owner?.username ?? null,
    caption: node.caption?.text ?? '',
    imageUrl:
      pickImage(node.image_versions2?.candidates) ??
      pickImage(node.carousel_media?.[0]?.image_versions2?.candidates) ??
      null,
  }
}

// 프로필의 팔로우 버튼. 버튼 이름 뒤에 아이콘 이름이 붙기도 해서("팔로잉 …") 앞부분으로 찾음 (2026-12-02 확인)
const followingButton = (page) => page.getByRole('button', { name: /^(팔로잉|요청됨)/ }).first()
const followButton = (page) => page.getByRole('button', { name: /^(팔로우|맞팔로우 하기)(?!\s*취소)/ }).first()

// 매장 계정을 확인하고 부계정으로 팔로우합니다. (매장 추가 승인할 때 사용)
// 반환: { fullName, followed: 'new' | 'already' | 'failed' }
export async function followAccount(context, username) {
  const page = await context.newPage()
  try {
    const res = await page.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(5000)
    if (page.url().includes('/accounts/login')) throw new LoginRequiredError()
    if (res?.status() === 404) throw new Error('존재하지 않는 계정입니다.')
    // 제목 예: "시로상점 (@shirostore_hongdae) • Instagram 사진 및 동영상"
    const title = await page.title()
    const fullName = title.match(/^(.*?)\s*\(@/)?.[1]?.trim() || null
    // 비공개 계정은 팔로우 요청을 보내지 않고 중단 (글을 볼 수 없어서 수집 불가)
    if (await page.getByText(/비공개 (프로필|계정)입니다|This account is private/).count()) {
      throw new Error('비공개 계정이라 수집할 수 없습니다. 거절해 주세요.')
    }

    if (await followingButton(page).count()) return { fullName, followed: 'already' }
    const follow = followButton(page)
    if (!(await follow.count())) return { fullName, followed: 'failed' }
    await follow.click()
    await page.waitForTimeout(3000)
    const ok = await followingButton(page).count()
    return { fullName, followed: ok ? 'new' : 'failed' }
  } finally {
    await page.close()
  }
}

// 팔로우 취소 (매장 추가가 실패했을 때, 크롤러가 방금 한 팔로우를 되돌림)
// 반환: 'unfollowed' | 'not-following' | 'failed'
export async function unfollowAccount(context, username) {
  const page = await context.newPage()
  try {
    await page.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(5000)
    if (page.url().includes('/accounts/login')) throw new LoginRequiredError()
    const following = followingButton(page)
    if (!(await following.count())) return 'not-following'
    await following.click() // 메뉴: 친한 친구… / 제한 / 팔로우 취소
    await page.waitForTimeout(2000)
    const cancel = page.getByRole('dialog').getByText(/^(팔로우 취소|요청 취소)$/).first()
    if (!(await cancel.count())) return 'failed'
    await cancel.click()
    await page.waitForTimeout(3000)
    return (await followingButton(page).count()) ? 'failed' : 'unfollowed'
  } finally {
    await page.close()
  }
}

// 팔로잉 피드(팔로우한 계정의 글만 시간순)에서 최근 글을 가져옵니다.
// 지난번 피드 확인 시각(stopBefore)보다 오래된 글이 나올 때까지 스크롤 → 실행 사이(밤사이 포함)에 올라온 글을 빠짐없이 봄
// stopBefore 가 없으면(처음) 이미 아는 글(knownCodes)이 2개 보일 때까지.
// 스크롤 한 번에 글 6개 정도. 평소엔 1~2번에서 멈춤. maxScrolls(360개 정도)까지 가도 못 닿으면 반환 배열의 complete=false
export async function fetchFollowingFeed(context, knownCodes, { maxScrolls = 60, stopBefore = null } = {}) {
  const page = await context.newPage()
  const found = new Map()
  page.on('response', async (res) => {
    const type = res.headers()['content-type'] ?? ''
    if (!type.includes('json') && !type.includes('javascript')) return
    try {
      const text = await res.text()
      if (!text.includes('taken_at')) return
      collectPosts(JSON.parse(text.replace(/^for \(;;\);/, '')), found)
    } catch {
      // 무시
    }
  })

  try {
    await page.goto('https://www.instagram.com/?variant=following', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(6000)
    if (page.url().includes('/accounts/login')) throw new LoginRequiredError()
    const html = await page.content()
    for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
      if (!m[1].includes('taken_at')) continue
      try {
        collectPosts(JSON.parse(m[1]), found)
      } catch {
        // 무시
      }
    }
    const reached = () => {
      if (found.size === 0) return false
      // 지난번 확인 시각보다 오래된 글이 2개 이상 (글 안에 섞인 다른 데이터 하나로 일찍 멈추지 않게)
      if (stopBefore) return [...found.values()].filter((n) => n.taken_at * 1000 <= stopBefore).length >= 2
      return [...found.keys()].filter((c) => knownCodes.has(c)).length >= 2
    }
    let complete = reached()
    for (let i = 0; i < maxScrolls && !complete; i++) {
      await page.mouse.wheel(0, 3000)
      await page.waitForTimeout(2000 + Math.random() * 1500)
      complete = reached()
    }
    // 피드가 비어 있으면(새 글 자체가 없음) 다 본 것으로 침
    if (found.size === 0) complete = true
    const posts = [...found.values()].map(toPost).sort((a, b) => b.postedAt.localeCompare(a.postedAt))
    posts.complete = complete
    return posts
  } finally {
    await page.close()
  }
}

// JSON 안에서 이 계정의 프로필 정보(username + biography)를 찾음
function collectProfile(value, username, out) {
  if (!value || typeof value !== 'object' || out.found) return
  if (Array.isArray(value)) return value.forEach((v) => collectProfile(v, username, out))
  if (value.username === username && typeof value.biography === 'string') {
    out.found = {
      fullName: value.full_name || null,
      bio: value.biography || null,
      externalUrl: value.external_url || value.bio_links?.[0]?.url || null,
      profilePicUrl: value.hd_profile_pic_url_info?.url || value.profile_pic_url_hd || value.profile_pic_url || null,
    }
    return
  }
  for (const v of Object.values(value)) collectProfile(v, username, out)
}

// 한 매장의 최근 게시물(보통 12개)을 가져옵니다.
// 반환한 배열에 .profile (프로필 사진·이름·소개글·링크)이 붙어 있습니다. 못 찾으면 null.
// 글 주소를 열어 지금 글 주인 아이디 읽기 (아이디를 바꿔도 글 주소는 그대로라 바뀐 아이디가 나옴)
// 반환: 아이디 / 글이 없거나 못 읽으면 null
export async function postOwner(context, code) {
  const page = await context.newPage()
  try {
    const res = await page.goto(`https://www.instagram.com/p/${code}/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(5000)
    if (page.url().includes('/accounts/login')) throw new LoginRequiredError()
    if (res?.status() === 404) return null
    const hrefs = await page.$$eval('a[href]', (as) => as.map((a) => a.getAttribute('href')))
    const re = new RegExp(`^/([A-Za-z0-9._]{1,30})/(?:p|reel)/${code}/`)
    for (const h of hrefs) {
      const m = h?.match(re)
      if (m) return m[1].toLowerCase()
    }
    return null
  } finally {
    await page.close()
  }
}

export async function fetchAccount(context, username) {
  const r = await readAccountPage(context, username)
  if (r.posts.length === 0) throw new NoPostsError()
  r.posts.profile = r.profile
  return r.posts
}

// 매장 신청 자동 검토용: 팔로우하지 않고 계정 페이지만 봄
// 반환: { status: 'ok' | 'missing' | 'private' | 'empty', fullName, profile, posts }
export async function inspectAccount(context, username) {
  return readAccountPage(context, username, { inspect: true })
}

const MORE_WAIT_MS = 10_000 // 글이 안 보일 때 더 기다리는 시간 (보이면 바로 멈춤)

async function readAccountPage(context, username, { inspect = false } = {}) {
  const page = await context.newPage()
  const found = new Map()
  const profile = { found: null }
  const badResponses = [] // 인스타가 거절·오류로 답한 요청 (글이 안 보일 때 원인 기록용)
  page.on('response', async (res) => {
    if (res.status() >= 400 && badResponses.length < 20) badResponses.push(`${res.status()} ${res.url().split('?')[0].slice(0, 120)}`)
    const type = res.headers()['content-type'] ?? ''
    if (!type.includes('json') && !type.includes('javascript')) return
    try {
      const text = await res.text()
      const hasPosts = text.includes('taken_at')
      const hasProfile = !profile.found && text.includes('"biography"')
      if (!hasPosts && !hasProfile) return
      const json = JSON.parse(text.replace(/^for \(;;\);/, ''))
      if (hasPosts) collectPosts(json, found)
      if (hasProfile) collectProfile(json, username, profile)
    } catch {
      // JSON이 아니거나 읽을 수 없는 응답은 무시
    }
  })

  try {
    const res = await page.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(6000)
    if (page.url().includes('/accounts/login')) throw new LoginRequiredError()

    let status = 'ok'
    let fullName = null
    if (inspect) {
      fullName = (await page.title()).match(/^(.*?)\s*\(@/)?.[1]?.trim() || null
      if (res?.status() === 404 || (await page.getByText(/페이지를 사용할 수 없습니다|Sorry, this page isn't available/).count())) {
        return { status: 'missing', fullName: null, profile: null, posts: [] }
      }
      if (await page.getByText(/비공개 (프로필|계정)입니다|This account is private/).count()) status = 'private'
    }

    // 첫 화면 HTML 안에 들어 있는 데이터도 확인
    const readHtml = async () => {
      const html = await page.content()
      for (const m of html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
        const hasPosts = m[1].includes('taken_at')
        const hasProfile = !profile.found && m[1].includes('"biography"')
        if (!hasPosts && !hasProfile) continue
        try {
          const json = JSON.parse(m[1])
          if (hasPosts) collectPosts(json, found)
          if (hasProfile) collectProfile(json, username, profile)
        } catch {
          // 무시
        }
      }
    }
    const ownPosts = () =>
      [...found.values()]
        .map(toPost)
        .filter((p) => !p.owner || p.owner === username)
        .sort((a, b) => b.postedAt.localeCompare(a.postedAt))
    await readHtml()

    // 수집할 때 글이 안 보이면: 더 기다림 → 그래도 없으면 새로고침 한 번. 그때의 화면 상태를 기록 (page-fail.mjs)
    if (!inspect && ownPosts().length === 0) {
      const waitMore = async () => {
        for (let t = 0; t < MORE_WAIT_MS && ownPosts().length === 0; t += 1000) await page.waitForTimeout(1000)
        if (ownPosts().length === 0) await readHtml()
        return ownPosts().length > 0
      }
      const state = async (status) => ({ status, otherPosts: found.size, hasProfile: !!profile.found, badResponses: badResponses.splice(0), ...(await pageState(page)) })
      const states = [await state(res?.status() ?? null)]
      let result = (await waitMore()) ? 'wait' : 'fail'
      // 요청이 너무 많다고 막힌 상태(429)면 새로고침하지 않음
      if (result === 'fail' && res?.status() !== 429) {
        const again = await page.reload({ waitUntil: 'domcontentloaded' })
        await page.waitForTimeout(6000)
        if (page.url().includes('/accounts/login')) throw new LoginRequiredError()
        await readHtml()
        if (ownPosts().length > 0 || (await waitMore())) result = 'reload'
        states.push(await state(again?.status() ?? null))
      }
      await recordPageFail(page, username, result, states)
    }

    const posts = ownPosts()
    if (status === 'ok' && posts.length === 0) status = 'empty'
    return { status, fullName: fullName ?? profile.found?.fullName ?? null, profile: profile.found, posts }
  } finally {
    await page.close()
  }
}
