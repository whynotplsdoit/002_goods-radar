// 관리자 화면 실시간 반영: 지켜보는 표가 바뀌면 reload 를 다시 부름
// - 바뀐 게 몰려 와도(크롤러가 글 수십 개를 한꺼번에 고칠 때 등) delay 동안 모아서 한 번만 다시 불러옴
// - 화면을 안 보고 있을 때(다른 탭·창 가림)는 불러오지 않고, 다시 볼 때 한 번 불러옴
// - 오래 가려져 있었으면(노트북 덮개 닫힘 등으로 실시간 연결이 끊겼을 수 있음) 바뀐 게 없어도 다시 볼 때 한 번 불러옴
// tables: ['posts', 'posts:INSERT'] 처럼 표 이름 (':' 뒤는 그 종류의 변화만: INSERT / UPDATE / DELETE)
// 표마다 실시간 알림을 켜 둬야 함 (supabase/23-admin-live.sql)
import { useEffect, useRef } from 'react'
import { supabase } from '../supabase.js'

const AWAY_RELOAD_MS = 60_000
let seq = 0

export function useLive(tables, reload, delay = 2000) {
  const key = tables.join(',')
  // 검색어·필터가 바뀐 최신 reload 를 부르도록 (구독은 다시 맺지 않음)
  const reloadRef = useRef(reload)
  useEffect(() => {
    reloadRef.current = reload
  }, [reload])

  useEffect(() => {
    let wait = null
    let missed = false
    let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : null

    const fire = () => {
      wait = null
      if (document.visibilityState !== 'visible') {
        missed = true
        return
      }
      reloadRef.current()
    }
    const changed = () => {
      if (!wait) wait = setTimeout(fire, delay)
    }

    const channel = supabase.channel(`admin-live-${++seq}`)
    for (const t of key.split(',')) {
      const [table, event = '*'] = t.split(':')
      channel.on('postgres_changes', { event, schema: 'public', table }, changed)
    }
    channel.subscribe()

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now()
        return
      }
      const away = hiddenAt && Date.now() - hiddenAt > AWAY_RELOAD_MS
      hiddenAt = null
      if (missed || away) {
        missed = false
        changed()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      clearTimeout(wait)
      document.removeEventListener('visibilitychange', onVisibility)
      supabase.removeChannel(channel)
    }
  }, [key, delay])
}
