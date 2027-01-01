import { createRouter, createWebHashHistory } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'
import { trackRoute, activeModule, settingsModule, visibleModuleTabs, firstVisibleModule, isModuleEnabled } from '@/composables/useModules'

declare module 'vue-router' {
  interface RouteMeta { module?: import('@/composables/useModules').ModuleKey; remountOnId?: boolean }
}

const router = createRouter({
  // 生产环境走 file:// 加载，必须用 hash 路由
  history: createWebHashHistory(),
  routes: [
    // meta.module 决定顶栏哪个 Tab 亮着，也是「切回来回到原位」的记账依据。
    // 设置页和引导页刻意不标：它们不属于任何模块，进去时 Tab 应该保持原样。
    {
      path: '/',
      name: 'home',
      component: () => import('@/pages/software/Home.vue'),
      meta: { module: 'software' }
    },
    {
      path: '/detail/:id',
      name: 'detail',
      component: () => import('@/pages/software/Detail.vue'),
      props: true,
      meta: { module: 'software', remountOnId: true }
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/pages/Settings.vue')
    },
    {
      path: '/tools',
      name: 'tools',
      component: () => import('@/pages/Tools.vue')
    },
    {
      path: '/confirm',
      name: 'confirm',
      component: () => import('@/pages/software/Confirm.vue'),
      meta: { module: 'software' }
    },
    {
      path: '/organize',
      name: 'organize',
      component: () => import('@/pages/software/Organize.vue'),
      meta: { module: 'software' }
    },
    {
      path: '/game',
      name: 'game-home',
      component: () => import('@/pages/game/Home.vue'),
      meta: { module: 'game' }
    },
    {
      path: '/game/:id',
      name: 'game-detail',
      component: () => import('@/pages/game/Detail.vue'),
      props: true,
      meta: { module: 'game', remountOnId: true }
    },
    {
      path: '/video',
      name: 'video-home',
      component: () => import('@/pages/video/Home.vue'),
      meta: { module: 'video' }
    },
    { path: '/video/discover', name: 'video-discover', component: () => import('@/pages/video/Discover.vue'), meta: { module: 'video' } },
    {
      path: '/video/:id',
      name: 'video-detail',
      component: () => import('@/pages/video/Detail.vue'),
      props: true,
      meta: { module: 'video', remountOnId: true }
    },
    {
      path: '/onboarding',
      name: 'onboarding',
      component: () => import('@/pages/Onboarding.vue')
    },
    { path: '/image', name: 'image-home', component: () => import('@/pages/image/Home.vue'), meta: { module: 'image' } },
    { path: '/image/:id', name: 'image-detail', component: () => import('@/pages/image/Detail.vue'), props: true, meta: { module: 'image', remountOnId: true } },
    { path: '/project', name: 'project-home', component: () => import('@/pages/project/Home.vue'), meta: { module: 'project' } },
    { path: '/project/:id', name: 'project-detail', component: () => import('@/pages/project/Detail.vue'), props: true, meta: { module: 'project', remountOnId: true } },
    { path: '/document', name: 'document-home', component: () => import('@/pages/document/Home.vue'), meta: { module: 'document' } },
    { path: '/document/:id', name: 'document-reader', component: () => import('@/pages/document/Reader.vue'), props: true, meta: { module: 'document', remountOnId: true } },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})

router.beforeEach((to) => {
  const settings = useSettingsStore()
  if (!settings.loaded) return true
  const onboarded = settings.settings.onboarded

  if (!onboarded && to.name !== 'onboarding') return { name: 'onboarding' }
  if (onboarded && to.name === 'onboarding') return { name: firstVisibleModule(settings.settings).home }
  if (to.meta.module) {
    const visible = visibleModuleTabs(settings.settings)
    if (!visible.some((tab) => tab.key === to.meta.module)) {
      return { name: firstVisibleModule(settings.settings).home, replace: true }
    }
  }
  if (to.name === 'settings') {
    const fallback = isModuleEnabled(settings.settings, activeModule.value)
      ? activeModule.value
      : firstVisibleModule(settings.settings).key
    const candidate = settingsModule(to.query.module, to.query.tab, fallback)
    const module = isModuleEnabled(settings.settings, candidate) ? candidate : fallback
    if (to.query.module !== module) return { name: 'settings', query: { ...to.query, module }, replace: true }
    activeModule.value = module
  }
  return true
})

// 记在 afterEach 而不是 beforeEach：被 onboarding 拦下来的那次跳转不算「去过」
router.afterEach((to) => trackRoute(to))

export default router
