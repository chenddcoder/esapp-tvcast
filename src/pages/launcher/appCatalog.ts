/**
 * 应用目录 = **线上 RuntimeController 的 catalog 接口**，再按本地白名单过滤。
 *
 * 数据来源：`GET /api/runtime/catalog`（RuntimeController.list，按 created_at DESC）。
 * 线上发过版的快应用都在里面（天气、游戏中心…），但启动器只展示**与微信小程序首页一致**
 * 的那三个：留言板 / 大屏便签 / NES 模拟器（陈兄 2026-11-21 要求：其他的都不要显示；
 * 2026-12-21 将「文件投屏」换成「大屏便签」，与小程序首页入口保持一致）。
 *
 * ## 本地白名单 + 元数据
 * 接口只给 `packageName / version / appName / icon / description`，没有分类和配色。
 * 分类决定 02 屏 chips，配色是图标加载失败时的兜底底 —— 这两样属于产品决策，
 * 不适合让后端下发（陈兄「不轻易新增字段」原则）。所以按包名在本地补。
 *
 * ## 图标
 * 图标不用服务端下发的 app-icons（和微信小程序里的视觉不一致），直接用本地资源 ——
 * 三个 PNG 是从小程序 `pages/home/index.wxss` 里 CSS 绘制的 `mb-icon / fc-icon / pad-icon`
 * 1:1 复刻成 SVG 再导出的（见 src/assets/app-icons）。
 *
 * ## 过滤
 * · 不在 VISIBLE_APPS 白名单里的包一律不显示（含本 launcher 自己 `cn.chenddcoder.tvcast`）。
 * · `cn.chenddcoder.hongjian` —— 二级入口，必须带 token/gameId 由游戏中心拉起，
 *   直接从启动器进会缺参数报错（见 esapp-game 的 nativeRouter.push）。
 *
 * ## ⚠️ 网络三端差异（踩过的坑，别改回去）
 * · 运行时页面（runtime.chenddcoder.cn）：catalog 与页面**同源**，相对路径 `/api/...` 最稳。
 * · 桌面端（tauri://localhost）：相对路径会打到 `tauri://localhost/api/...` → 必然 404，
 *   必须用绝对地址让 desktop-runtime 的 `proxy_fetch.js` 走 Rust 代理（已覆盖 chenddcoder.cn）。
 * · web-runtime 的 fetch **返回的不是标准 Response**：`r.headers.get` 会 TypeError，
 *   且异常落在未捕获 Promise 里 → 轮询/请求静默停死。所以读 body 一律 `text()` + JSON.parse，
 *   并且整段 try/catch。
 */
import { computed, reactive, ref } from 'vue'
import type { AppCategory, AppItem } from './appTypes'

/** 本地图标：由小程序首页 CSS 绘制的 mb-icon / fc-icon / pad-icon 1:1 复刻导出 */
import iconMessageboard from '../../assets/app-icons/app-messageboard.png'
import iconLivingroom from '../../assets/app-icons/app-livingroom.png'
import iconNes from '../../assets/app-icons/app-nes.png'

/** 与运行时同一个后端（runtime 站点的 /api 已反代到 vue-ai-server:8081） */
const CATALOG_ORIGIN = 'https://www.chenddcoder.cn'

interface VisibleApp {
  name: string
  category: AppCategory
  glyph: string
  c1: string
  c2: string
  icon: string
}

/**
 * 白名单：只展示微信小程序首页那三个入口。
 * name 与小程序对齐（接口里的「投屏台 / 卡带机」是旧发版名）。
 */
const VISIBLE_APPS: Record<string, VisibleApp> = {
  'es.com.messageboard.tv': { name: '留言板', category: '工具', glyph: '留', c1: '#E75F3C', c2: '#BC3C1B', icon: iconMessageboard },
  // 2026-12-21：文件投屏 → 大屏便签（es.com.livingroom.tv）；2026-12-23 改名「大屏阅读」；2026-12-25 改名「大屏阅读器」并换新图标（app-livingroom.png：电视屏里一页带朱砂书签的阅读页，同时更新小程序首页 .fc-icon）。
  'es.com.livingroom.tv': { name: '大屏阅读器', category: '工具', glyph: '读', c1: '#4A7168', c2: '#2F534C', icon: iconLivingroom },
  // 2026-11-29：NES 已迁到 cn.chenddcoder.nes（新仓发布），旧 es.com.nes.tv 停在 1.0.22 不再更新
  'cn.chenddcoder.nes': { name: 'NES 模拟器', category: '游戏', glyph: 'N', c1: '#D84036', c2: '#A92B23', icon: iconNes },
}

/**
 * 接口不通时的兜底：白名单本身就能渲染（点击仍需线上包可解析）。
 * 顺序即展示顺序：留言板 / 大屏便签 / NES 模拟器。
 */
const FALLBACK_APPS: AppItem[] = Object.entries(VISIBLE_APPS).map(([pkg, m]) => ({
  name: m.name,
  glyph: m.glyph,
  c1: m.c1,
  c2: m.c2,
  category: m.category,
  pkg,
  icon: m.icon,
}))

/** 展示顺序：接口按 created_at DESC 返回，会和首页入口顺序对不上，统一按白名单顺序排 */
const ORDER = Object.keys(VISIBLE_APPS)

/** 拉取状态（页面可据此显示「正在读取应用列表…」/「离线，仅显示已缓存的应用」） */
export const catalogState = reactive({
  phase: 'idle' as 'idle' | 'loading' | 'ready' | 'fallback',
  message: '',
  updatedAt: 0,
})

/** 应用目录（响应式；初值为兜底列表，接口回来后原地替换） */
export const ALL_APPS = ref<AppItem[]>(FALLBACK_APPS)

export const INSTALLED_APPS = computed(() => ALL_APPS.value)

/** 分类出现顺序（只列目录里真实存在的分类） */
export const CATEGORY_ORDER = computed(() =>
  (['游戏', '工具'] as AppCategory[]).filter((c) => ALL_APPS.value.some((x) => x.category === c))
)

/**
 * 搜索框阈值：少于这个数时「全部应用」不摆搜索框 ——
 * 对两三个应用做搜索是无意义交互（元素不过载），且 TV 遥控器输入文字体验很差。
 * ⚠️ 分类 chips 不设阈值，永远显示（陈兄 2026-09-12 要求：tab 留着方便扩展）。
 */
export const SEARCH_MIN_APPS = 6
export const showSearch = computed(() => ALL_APPS.value.length >= SEARCH_MIN_APPS)

/** 分类计数（含「全部」），用于 02 屏 chips */
export const CATEGORY_COUNTS = computed(() => [
  { key: 'all' as const, label: '全部', count: ALL_APPS.value.length },
  ...CATEGORY_ORDER.value.map((c) => ({
    key: c,
    label: c,
    count: ALL_APPS.value.filter((x) => x.category === c).length,
  })),
])

/**
 * catalog 请求地址。
 * 同源（运行时页面）用相对路径；桌面端必须绝对地址，否则代理钩子拦不到。
 */
function catalogUrl(): string {
  const g: any = typeof window !== 'undefined' ? window : {}
  if (g.__TAURI__) return `${CATALOG_ORIGIN}/api/runtime/catalog`
  if (typeof location !== 'undefined' && /chenddcoder\.cn$/.test(location.hostname)) {
    return '/api/runtime/catalog'
  }
  return `${CATALOG_ORIGIN}/api/runtime/catalog`
}

/** 各家 fetch 的响应形态不一：web-runtime 给的不是标准 Response */
async function readJson(res: any): Promise<any> {
  if (!res) return null
  if (typeof res.json === 'function') {
    try {
      return await res.json()
    } catch (_e) {
      /* 落到 text 分支 */
    }
  }
  if (res.data !== undefined && res.code !== undefined) return res
  if (typeof res.text === 'function') {
    const t = await res.text()
    return t ? JSON.parse(t) : null
  }
  if (typeof res === 'string') return JSON.parse(res)
  return res
}

function toAppItem(row: any): AppItem | null {
  const pkg = String(row?.packageName || '')
  const meta = VISIBLE_APPS[pkg]
  // 白名单外的一律不显示（接口里有天气、游戏中心等，产品上不要）
  if (!meta) return null
  return {
    name: meta.name,
    glyph: meta.glyph,
    c1: meta.c1,
    c2: meta.c2,
    category: meta.category,
    pkg,
    icon: meta.icon,
    meta: row?.version ? `v${row.version}` : undefined,
  }
}

/**
 * 拉一次应用目录。**失败不抛**（页面不该因为后端抖动而空白），
 * 保留当前列表并把 phase 标成 fallback。
 */
export async function loadCatalog(): Promise<void> {
  if (catalogState.phase === 'loading') return
  catalogState.phase = 'loading'
  try {
    const res = await fetch(catalogUrl(), { method: 'GET' })
    const body = await readJson(res)
    const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : []
    const apps = rows.map(toAppItem).filter((x: AppItem | null): x is AppItem => !!x)
    apps.sort((a, b) => ORDER.indexOf(String(a.pkg)) - ORDER.indexOf(String(b.pkg)))
    if (!apps.length) throw new Error('catalog 返回空列表')
    ALL_APPS.value = apps
    catalogState.phase = 'ready'
    catalogState.message = ''
    catalogState.updatedAt = Date.now()
  } catch (e: any) {
    catalogState.phase = 'fallback'
    catalogState.message = String((e && e.message) || e || '应用列表获取失败')
    // 保持现有列表（可能是兜底、也可能是上次成功的结果）
  }
}
