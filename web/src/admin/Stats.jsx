// 통계: 사용 행동 기록(events)을 기간별로 모아 보여줌 (숫자는 DB 함수 admin_stats 가 세고, 화면은 이름만 붙임)
// 방문자·방문 수, 일별 방문자, 기기·유입 경로, 매장별 관심도, 인스타 클릭 많은 글, 인기 검색어, 기능 사용
import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../supabase.js'
import { useLive } from './useLive.js'
import { titleOf } from '../format.js'

const PERIODS = [
  { days: 1, label: '오늘' },
  { days: 7, label: '7일' },
  { days: 30, label: '30일' },
  { days: 90, label: '90일' },
]
// 탭 기록 이름 → 보기 쉬운 이름 ("map" 은 예전 지도 탭 이름을 그대로 쓰는 매장 탭)
const TAB_LABELS = {
  map: '매장',
  'shops:list': '매장 › 목록 보기',
  'shops:map': '매장 › 지도 보기',
}

const FEATURE_LABELS = {
  tab: '분류 탭 바꾸기',
  sort: '정렬 바꾸기',
  filter: '필터 사용',
  search: '검색',
  search_keyword: '인기 키워드 누름',
  more: '글 상세 보기',
  new_posts: '새 소식 버튼',
  shop_open: '매장 정보 창 열기',
  shop_only: '이 매장 소식만 보기',
  map_click: '네이버 지도',
  phone_click: '전화 걸기',
  insta_click: '원본 보기 (인스타)',
  request_open: '매장 추가 신청 창',
  request_submit: '매장 추가 신청 완료',
}
const DEVICE_LABELS = { mobile: '휴대폰', tablet: '태블릿', pc: 'PC' }

export default function Stats() {
  // 마지막으로 고른 기간을 브라우저에 기억 (새로고침해도 유지, 처음엔 7일)
  const [days, setDaysState] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('stats-days'))
      return PERIODS.some((p) => p.days === saved) ? saved : 7
    } catch {
      return 7
    }
  })
  const setDays = (d) => {
    setDaysState(d)
    try {
      localStorage.setItem('stats-days', String(d))
    } catch {
      // 저장 못 해도 화면은 그대로 동작
    }
  }
  const [data, setData] = useState(null) // DB가 센 결과 (supabase/23-admin-live.sql 의 admin_stats)
  const [error, setError] = useState('')
  const [names, setNames] = useState(new Map())
  const [titles, setTitles] = useState(new Map())

  // 통계 숫자는 DB에서 세어 결과만 받음 (기록이 많아져도 받는 양이 몇 KB)
  const load = useCallback(async () => {
    const { data: d, error: err } = await supabase.rpc('admin_stats', { p_days: days })
    if (err) {
      setError(err.message)
      setData(null)
      return
    }
    setError('')
    setData({ days, ...d })
  }, [days])

  useEffect(() => {
    load()
  }, [load])
  // 사용 기록이 새로 쌓이면 다시 셈 (방문자가 많아도 5초에 한 번까지)
  useLive(['events:INSERT', 'events:DELETE'], load, 5000)

  const loadNames = useCallback(async () => {
    const { data: a } = await supabase.from('accounts').select('username, display_name')
    setNames(new Map((a ?? []).map((x) => [x.username, x.display_name])))
  }, [])
  useEffect(() => {
    loadNames()
  }, [loadNames])
  useLive(['accounts'], loadNames)

  // 기간을 바꾸면 새 결과가 올 때까지 "불러오는 중"
  const s = data?.days === days ? data : null
  const favs = s?.favs ?? null

  // 화면에 보일 이름으로 바꾸고, 같은 이름은 합쳐서 다시 순위 매김
  const relabel = (rows, labelOf, limit) => {
    const m = new Map()
    for (const r of rows) {
      const k = labelOf(r)
      if (k == null || k === '') continue
      m.set(k, (m.get(k) ?? 0) + r[r.length - 1])
    }
    const out = [...m].sort((a, b) => b[1] - a[1])
    return limit ? out.slice(0, limit) : out
  }
  const FILTER_NAMES = { type: '종류', region: '지역', shop: '매장', shop_type: '매장 탭 종류', shop_area: '매장 탭 지역', shop_section: '매장 탭 펼치기' }
  const view = s && {
    ...s,
    devices: relabel(s.devices, ([k]) => DEVICE_LABELS[k] ?? k),
    tabs: relabel(s.tabs, ([k]) => TAB_LABELS[k] ?? k),
    // 즐겨찾기 추가·해제는 아래 "단골 매장 인기 순위"에서 따로 봄
    filters: relabel(
      s.filters,
      ([target, value]) =>
        target === 'hide_past'
          ? '끝난 행사 숨기기'
          : target === 'favorite_only'
            ? '단골 매장 소식만'
            : `${FILTER_NAMES[target] ?? target}: ${value === 'all' ? '전체' : (names.get(value) ?? value)}`,
      10,
    ),
  }

  // 인스타 클릭 많은 글 제목 불러오기
  const postCodes = (s?.posts ?? []).map(([c]) => c).join(',')
  useEffect(() => {
    if (!postCodes) return
    supabase
      .from('posts')
      .select('code, caption, account_username')
      .in('code', postCodes.split(','))
      .then(({ data: p }) => setTitles(new Map((p ?? []).map((x) => [x.code, x]))))
  }, [postCodes])

  return (
    <div className="a-stack">
      <div className="a-h2-row">
        <h2 className="a-h2">사용 통계</h2>
        <div className="a-seg" role="group" aria-label="기간">
          {PERIODS.map((p) => (
            <button key={p.days} className={days === p.days ? 'on' : ''} onClick={() => setDays(p.days)}>
              {p.label}
            </button>
          ))}
        </div>
        <button className="a-btn a-small" onClick={load}>
          새로고침
        </button>
      </div>

      {error && (
        <div className="a-alert warn">
          통계를 불러오지 못했습니다: {error}
          <br />
          supabase/23-admin-live.sql 을 실행했는지 확인하세요.
        </div>
      )}
      {!view && !error && <p className="a-empty">불러오는 중…</p>}

      {view && (
        <>
          <div className="a-stats">
            <Stat label="방문자" value={view.visitors} note="브라우저 기준 고유 방문자" />
            <Stat label="방문" value={view.sessions} note="사이트를 연 횟수" />
            <Stat label="기록된 행동" value={view.events} note="클릭·검색·필터 등" />
          </div>

          {days > 1 && <DailyChart data={view.daily} />}

          <div className="a-two">
            <RankCard title="기기" rows={view.devices} />
            <RankCard title="유입 경로" rows={view.refs} />
          </div>

          <section className="a-card a-pad">
            <h3 className="a-h3">매장별 관심도</h3>
            {view.shops.length === 0 ? (
              <p className="a-empty">기록이 없습니다.</p>
            ) : (
              <table className="a-table">
                <thead>
                  <tr>
                    <th>매장</th>
                    <th>정보 창</th>
                    <th>원본 보기</th>
                    <th>지도</th>
                    <th>전화</th>
                    <th>합계</th>
                  </tr>
                </thead>
                <tbody>
                  {view.shops.map((r) => (
                    <tr key={r.u}>
                      <td>{names.get(r.u) ?? r.u}</td>
                      <td>{r.open}</td>
                      <td>{r.insta}</td>
                      <td>{r.map}</td>
                      <td>{r.phone}</td>
                      <td className="a-strong">{r.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="a-card a-pad">
            <h3 className="a-h3">단골 매장 인기 순위</h3>
            {!favs ? (
              <p className="a-empty">불러오는 중…</p>
            ) : favs.length === 0 ? (
              <p className="a-empty">아직 단골 매장 기록이 없습니다.</p>
            ) : (
              <table className="a-table">
                <thead>
                  <tr>
                    <th>매장</th>
                    <th>지금 단골</th>
                    <th>추가 ({PERIODS.find((p) => p.days === days)?.label})</th>
                    <th>해제 ({PERIODS.find((p) => p.days === days)?.label})</th>
                  </tr>
                </thead>
                <tbody>
                  {favs.map((r) => (
                    <tr key={r.u}>
                      <td>{names.get(r.u) ?? r.u}</td>
                      <td className="a-strong">{r.now}명</td>
                      <td>{r.added}</td>
                      <td>{r.removed}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="a-muted a-small-text">
              "지금 단골"은 브라우저마다 마지막으로 누른 상태(추가/해제)로 센 사람 수입니다. 예전 필터에서 옮겨진 단골 매장과 브라우저 기록을
              지운 경우는 셀 수 없어서 실제보다 조금 다를 수 있습니다.
            </p>
          </section>

          <section className="a-card a-pad">
            <h3 className="a-h3">원본 보러 간 글</h3>
            {view.posts.length === 0 ? (
              <p className="a-empty">기록이 없습니다.</p>
            ) : (
              <ol className="a-rank">
                {view.posts.map(([code, n]) => {
                  const p = titles.get(code)
                  return (
                    <li key={code}>
                      <a href={`https://www.instagram.com/p/${code}/`} target="_blank" rel="noopener noreferrer">
                        {p ? `${names.get(p.account_username) ?? ''} · ${titleOf(p.caption) || '(본문 없음)'}` : `${code} (삭제된 글)`}
                      </a>
                      <span className="a-num">{n}</span>
                    </li>
                  )
                })}
              </ol>
            )}
          </section>

          <div className="a-two">
            <RankCard title="인기 검색어" rows={view.searches} />
            <RankCard title="많이 쓴 필터" rows={view.filters} />
          </div>
          <div className="a-two">
            <RankCard title="많이 본 탭" rows={view.tabs} />
            <RankCard title="기능 사용" rows={view.features.map(([k, v]) => [FEATURE_LABELS[k] ?? k, v])} />
          </div>
          <p className="a-muted a-small-text">
            개인을 알아볼 수 있는 정보는 기록하지 않습니다. 관리자 화면과 개발 중(localhost) 접속은 통계에서 빠집니다. 기록은 180일 보관합니다.
            방문자 수·유입 경로의 더 자세한 그래프는 Vercel 프로젝트의 Analytics 탭에서도 볼 수 있습니다.
          </p>
        </>
      )}
    </div>
  )
}

function Stat({ label, value, note }) {
  return (
    <div className="a-card a-stat">
      <span className="a-muted">{label}</span>
      <b>{value.toLocaleString('ko-KR')}</b>
      <span className="a-muted a-small-text">{note}</span>
    </div>
  )
}

// 순위 목록 + 비율 막대 (한 가지 색)
function RankCard({ title, rows }) {
  const max = rows[0]?.[1] ?? 0
  return (
    <section className="a-card a-pad">
      <h3 className="a-h3">{title}</h3>
      {rows.length === 0 ? (
        <p className="a-empty">기록이 없습니다.</p>
      ) : (
        <ul className="a-bars">
          {rows.map(([k, v]) => (
            <li key={k}>
              <span className="a-bar-label" title={k}>
                {k}
              </span>
              <span className="a-bar-track" aria-hidden="true">
                <span className="a-bar-fill" style={{ width: `${(v / max) * 100}%` }} />
              </span>
              <span className="a-num">{v}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

// 일별 방문자 막대 그래프 (한 계열이라 범례 없음, 막대에 마우스를 올리면 값 표시)
function DailyChart({ data }) {
  const max = Math.max(1, ...data.map((d) => d.value))
  const step = data.length > 31 ? 7 : data.length > 10 ? 3 : 1 // 날짜 라벨 간격
  return (
    <section className="a-card a-pad">
      <h3 className="a-h3">일별 방문자</h3>
      <div className="a-chart" role="img" aria-label={data.map((d) => `${d.day} ${d.value}명`).join(', ')}>
        <div className="a-chart-max a-muted">{max}명</div>
        <div className="a-chart-bars">
          {data.map((d, i) => (
            <div key={d.day} className="a-col" tabIndex={0} aria-label={`${d.day} ${d.value}명`}>
              <span className="a-tip">
                {d.day.slice(5).replace('-', '.')} · {d.value}명
              </span>
              <span className="a-col-bar" style={{ height: `${(d.value / max) * 100}%` }} />
              <span className="a-col-label">{i % step === 0 || i === data.length - 1 ? d.day.slice(5).replace('-', '.') : ''}</span>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
