// 매장 페이지에서 글이 바로 안 보였을 때의 화면 상태 기록 (원인 찾기용, 이 컴퓨터에만 저장)
// 폴더: %LOCALAPPDATA%\goods-radar\page-fail
//   log.jsonl        한 줄에 한 번. result: 'wait'(더 기다려서 보임) | 'reload'(새로고침해서 보임) | 'fail'(끝내 안 보임)
//   <시각>_<아이디>.png  끝내 안 보였을 때의 화면
import fs from 'node:fs/promises'
import path from 'node:path'
import { PROFILE_DIR } from './profile.mjs'

export const PAGE_FAIL_DIR = path.join(path.dirname(PROFILE_DIR), 'page-fail')
const KEEP_LINES = 500
const KEEP_SHOTS = 30

// 기록이 실패해도 수집은 멈추지 않음
export async function recordPageFail(page, username, result, states) {
  try {
    await fs.mkdir(PAGE_FAIL_DIR, { recursive: true })
    const at = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' })
    const file = path.join(PAGE_FAIL_DIR, 'log.jsonl')
    const lines = (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean)
    lines.push(JSON.stringify({ at, username, result, states }))
    await fs.writeFile(file, lines.slice(-KEEP_LINES).join('\n') + '\n', 'utf8')
    if (result !== 'fail') return
    await page.screenshot({ path: path.join(PAGE_FAIL_DIR, `${at.replace(/[: ]/g, '-')}_${username}.png`), timeout: 10_000 })
    const shots = (await fs.readdir(PAGE_FAIL_DIR)).filter((f) => f.endsWith('.png')).sort()
    for (const f of shots.slice(0, -KEEP_SHOTS)) await fs.unlink(path.join(PAGE_FAIL_DIR, f))
  } catch {
    // 무시
  }
}

// 지금 화면 상태: 주소, 제목, 보이는 글자 앞부분
export async function pageState(page) {
  try {
    const text = await page.locator('body').innerText({ timeout: 5000 })
    return { url: page.url(), title: await page.title(), text: text.replace(/\s+/g, ' ').slice(0, 400) }
  } catch (err) {
    return { url: page.url(), error: String(err?.message ?? err).split('\n')[0] }
  }
}
