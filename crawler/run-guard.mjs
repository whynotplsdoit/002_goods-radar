// 감시(watch.mjs) 실행 지킴이: 멈춘 실행이 남아 다음 실행을 막지 않게, 두 실행이 겹치지 않게
//
// 작업 스케줄러의 30분 제한은 바깥 실행기(wscript)만 끄고 안쪽 node 는 남깁니다.
// 그래서 node 가 굳으면 계속 남아 이후 실행이 전부 막혔습니다 (2026-12-07 17시 ~ 12-08 8시, 15시간 수집 0).
//   1) 진행 기록(log 한 줄)이 STALL_MS 넘게 없으면 → 스스로 브라우저를 닫고 종료
//   2) 시작할 때 이전 실행이 살아 있으면
//      - 진행 중(최근 진행 기록 있음) → 겹치지 않게 이번 실행은 바로 끝냄
//      - 진행 기록이 STALL_MS 넘게 없음 → 굳은 것으로 보고 끄고 이번 실행 시작
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { PROFILE_DIR } from './profile.mjs'

export const STALL_MS = Number(process.env.WATCH_STALL_MS) || 10 * 60_000 // 시험할 때만 WATCH_STALL_MS 로 줄임
const LOCK = path.join(path.dirname(PROFILE_DIR), 'watch-lock.json')
const CHECK_MS = 30_000

let started = false
let startedAt = Date.now()
let lastBeat = startedAt
let onStall = null

const readLock = () => {
  try {
    return JSON.parse(fs.readFileSync(LOCK, 'utf8'))
  } catch {
    return null
  }
}
const writeLock = () => {
  try {
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, startedAt, beatAt: lastBeat }), 'utf8')
  } catch {
    // 기록 실패는 수집을 멈추지 않음
  }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM' // 살아 있지만 권한이 없음 (관리자 권한으로 돈 실행 등)
  }
}
// 기록된 번호가 지금도 node 인지 (끝난 실행의 번호를 다른 프로그램이 물려받았을 수 있으므로)
// 컴퓨터가 바쁘면 tasklist 한 번에 10초 넘게 걸리기도 함 (2026-12-08 확인) → 넉넉히 기다리고, 확인 못 하면 node 로 봄
const isNode = (pid) => {
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 60_000 })
    return /^"node\.exe"/i.test(out.trim())
  } catch {
    return true
  }
}
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const LOCK_MAX_AGE_MS = 12 * 3600_000 // 이보다 오래된 기록은 남은 찌꺼기로 봄

// 진행 기록: log() 가 한 줄 쓸 때마다 부름 (지킴이를 켜지 않은 스크립트에서는 아무 일도 안 함)
export function beat() {
  if (!started) return
  lastBeat = Date.now()
  writeLock()
}

// 실행 시작. 이전 실행이 진행 중이면 { skip: true } (이번 실행은 끝내야 함)
// stall: 멈춤 감지 시 부를 함수 (브라우저 닫기 등). 끝나면 종료
export function startGuard({ stall } = {}) {
  const prev = readLock()
  let note = null
  const fresh = prev && Date.now() - (prev.startedAt ?? 0) < LOCK_MAX_AGE_MS
  if (fresh && prev.pid && prev.pid !== process.pid && alive(prev.pid) && isNode(prev.pid)) {
    const idle = Date.now() - (prev.beatAt ?? prev.startedAt ?? 0)
    if (idle < STALL_MS) {
      console.log(`이전 실행(${prev.pid})이 아직 진행 중이라 이번 실행은 건너뜁니다. (마지막 진행 ${Math.round(idle / 60_000)}분 전)`)
      return { skip: true }
    }
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(prev.pid)], { stdio: 'ignore', timeout: 60_000 })
    } catch {
      // 아래에서 실제로 꺼졌는지 확인
    }
    for (let i = 0; i < 10 && alive(prev.pid); i++) sleepSync(1000) // 꺼지는 데 시간이 걸릴 수 있음
    const killed = !alive(prev.pid)
    note = `⚠ 이전 실행(${prev.pid})이 ${Math.round(idle / 60_000)}분 넘게 진행 없이 멈춰 있어 ${killed ? '끄고' : '끄려 했으나 실패, 그대로'} 새로 시작`
  }
  started = true
  startedAt = Date.now()
  lastBeat = startedAt
  writeLock()
  onStall = stall ?? null
  process.on('exit', () => {
    if (readLock()?.pid === process.pid) {
      try {
        fs.unlinkSync(LOCK)
      } catch {
        // 무시
      }
    }
  })
  const timer = setInterval(async () => {
    const idle = Date.now() - lastBeat
    if (idle < STALL_MS) return
    clearInterval(timer)
    if (!onStall) console.log(`✗ ${Math.round(idle / 60_000)}분 넘게 진행이 없어 이번 실행을 멈춥니다.`)
    // 정리(브라우저 닫기·기록)가 또 굳어도 30초 뒤엔 무조건 종료
    setTimeout(() => process.exit(1), 30_000)
    try {
      await onStall?.(idle)
    } catch {
      // 무시
    }
    process.exit(1)
  }, CHECK_MS)
  timer.unref() // 할 일이 끝났는데 이 타이머 때문에 안 끝나는 일이 없게
  return { skip: false, note }
}
