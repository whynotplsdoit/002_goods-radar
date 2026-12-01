// 메인 계정이 팔로우하는 계정 목록 읽기 + 언팔한 매장 삭제
//
// 인스타 팔로잉 API는 한 번 읽을 때마다 몇 개씩 빠뜨리고 같은 계정을 두 번 주기도 해서
// 여러 번 읽어 합침. 새로 늘어나는 계정이 없을 때까지 (최소 3번, 최대 6번)
import { db } from './db.mjs'
import { LoginRequiredError } from './instagram.mjs'
import { withThumbs } from './shrink.mjs'

const APP_ID = '936619743392459'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 반환: 팔로우 중인 계정 이름 Set
export async function fetchFollowing(context) {
  const page = await context.newPage()
  try {
    await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' })
    if (page.url().includes('/accounts/login')) throw new LoginRequiredError()
    // 로그인 쿠키가 조금 늦게 잡힐 때가 있어서 기다림
    let uid = null
    for (let i = 0; i < 10 && !uid; i++) {
      await page.waitForTimeout(2000)
      uid = (await context.cookies('https://www.instagram.com')).find((c) => c.name === 'ds_user_id')?.value
    }
    if (!uid) throw new LoginRequiredError()

    const all = new Set()
    let quiet = 0
    for (let round = 0; round < 6; round++) {
      const r = await page.evaluate(
        async ({ uid, APP_ID }) => {
          const out = []
          let max = ''
          let pages = 0
          do {
            const res = await fetch(`/api/v1/friendships/${uid}/following/?count=100&order=date_followed_latest${max ? `&max_id=${max}` : ''}`, {
              headers: { 'X-IG-App-ID': APP_ID },
              credentials: 'include',
            })
            if (!res.ok) return { error: res.status }
            const j = await res.json()
            out.push(...(j.users ?? []).map((u) => u.username))
            max = j.next_max_id ?? ''
            pages++
            await new Promise((ok) => setTimeout(ok, 1500))
          } while (max && pages < 10)
          return { out }
        },
        { uid, APP_ID },
      )
      if (r.error) throw new Error(`팔로잉 목록을 읽지 못함 (HTTP ${r.error})`)
      const before = all.size
      for (const u of r.out) all.add(u)
      quiet = all.size === before ? quiet + 1 : 0
      if (round >= 2 && quiet >= 1) break
      await sleep(3000)
    }
    return all
  } finally {
    await page.close()
  }
}

// 최근에 팔로우한 계정 (order=date_followed_latest: 최근 팔로우한 순) → 실행마다 요청 1번
export async function fetchRecentFollowing(context, count = 30) {
  const page = await context.newPage()
  try {
    await page.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded' })
    if (page.url().includes('/accounts/login')) throw new LoginRequiredError()
    let uid = null
    for (let i = 0; i < 10 && !uid; i++) {
      await page.waitForTimeout(2000)
      uid = (await context.cookies('https://www.instagram.com')).find((c) => c.name === 'ds_user_id')?.value
    }
    if (!uid) throw new LoginRequiredError()
    const r = await page.evaluate(
      async ({ uid, APP_ID, count }) => {
        const res = await fetch(`/api/v1/friendships/${uid}/following/?count=${count}&order=date_followed_latest`, { headers: { 'X-IG-App-ID': APP_ID }, credentials: 'include' })
        if (!res.ok) return { error: res.status }
        return { out: ((await res.json()).users ?? []).map((u) => u.username) }
      },
      { uid, APP_ID, count },
    )
    if (r.error) throw new Error(`팔로잉 목록을 읽지 못함 (HTTP ${r.error})`)
    return r.out
  } finally {
    await page.close()
  }
}

// 매장 삭제: 사진 파일(글 사진·작은 사진·프로필 사진) → 매장 (글·지점은 DB에서 같이 지워짐)
export async function deleteShop(username) {
  const { data: pics, error: pe } = await db.from('posts').select('image_path').eq('account_username', username).not('image_path', 'is', null)
  if (pe) throw new Error(pe.message)
  const { data: acct } = await db.from('accounts').select('profile_image_path').eq('username', username).maybeSingle()
  const paths = [...withThumbs(pics.map((p) => p.image_path)), acct?.profile_image_path].filter(Boolean)
  for (let i = 0; i < paths.length; i += 100) {
    const { error } = await db.storage.from('post-images').remove(paths.slice(i, i + 100))
    if (error) throw new Error(`사진 삭제 실패: ${error.message}`)
  }
  const { error } = await db.from('accounts').delete().eq('username', username)
  if (error) throw new Error(error.message)
  return paths.length
}
