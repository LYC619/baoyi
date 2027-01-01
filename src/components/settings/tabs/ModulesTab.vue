<script setup lang="ts">
import { tr } from '@/i18n'
import { computed, ref, type Component } from 'vue'
import { AppWindow, BookOpen, Film, FolderKanban, Gamepad2, Images, RotateCcw } from 'lucide-vue-next'
import { useSettingsStore } from '@/stores/settings'
import { useToast } from '@/composables/useToast'
import { enabledModuleSet } from '@/composables/useModules'
import { errorMessage } from '@/utils'
import type { AppModuleKey } from '@/types'

interface ModuleDescriptor {
  key: AppModuleKey
  label: string
  description: string
  icon: Component
}

const MODULES: ModuleDescriptor[] = [
  {
    key: 'project',
    get label() { return tr('项目') },
    get description() { return tr('管理个人开发项目与参考目录，记录进展便签、项目日志，并关联相关资料。') },
    icon: FolderKanban
  },
  {
    key: 'software',
    get label() { return tr('软件') },
    get description() { return tr('整理本地绿色软件与常用工具，记录用途、分类、标签与快速启动入口。') },
    icon: AppWindow
  },
  {
    key: 'game',
    get label() { return tr('游戏') },
    get description() { return tr('收录本地单机游戏，支持启动统计、攻略关联、目录整理与存档备份。') },
    icon: Gamepad2
  },
  {
    key: 'video',
    get label() { return tr('影视') },
    get description() { return tr('统一管理本地影视与音频合集、分集刮削、播放进度与在线来源。') },
    icon: Film
  },
  {
    key: 'image',
    get label() { return tr('图片') },
    get description() { return tr('浏览与整理本地照片、杂图与漫画，支持沉浸阅读与书签进度。') },
    icon: Images
  },
  {
    key: 'document',
    get label() { return tr('文库') },
    get description() { return tr('阅读与归档 PDF、EPUB、TXT、Markdown 等电子书与文档，保留摘录与反向关联。') },
    icon: BookOpen
  }
]

const ALL_KEYS: AppModuleKey[] = MODULES.map((m) => m.key)
const settings = useSettingsStore()
const { success, error } = useToast()
const busy = ref(false)

const enabledSet = computed(() => enabledModuleSet(settings.settings))
const enabledCount = computed(() => enabledSet.value.size)
const allEnabled = computed(() => enabledCount.value === ALL_KEYS.length)
const hiddenPrivacySet = computed(() => new Set<string>(settings.settings.privacy_rules?.hidden_modules ?? []))

function isLastEnabled(key: AppModuleKey): boolean {
  return enabledSet.value.has(key) && enabledCount.value <= 1
}

function isLastVisibleUnderPrivacy(key: AppModuleKey): boolean {
  if (!enabledSet.value.has(key) || hiddenPrivacySet.value.has(key)) return false
  const remainingVisible = ALL_KEYS.filter(
    (k) => k !== key && enabledSet.value.has(k) && !hiddenPrivacySet.value.has(k)
  )
  return remainingVisible.length === 0
}

function isLockedEnabled(key: AppModuleKey): boolean {
  return isLastEnabled(key) || isLastVisibleUnderPrivacy(key)
}

async function toggleModule(mod: ModuleDescriptor, checked: boolean): Promise<void> {
  if (busy.value) return
  if (!checked && isLastEnabled(mod.key)) {
    error(tr('至少需要保留 1 个已启用模块'))
    return
  }
  if (!checked && isLastVisibleUnderPrivacy(mod.key)) {
    error(tr('其余已启用模块均已设为隐私隐藏，请先调整「隐私内容显示」后再关闭此模块'))
    return
  }
  const next = checked
    ? ALL_KEYS.filter((k) => enabledSet.value.has(k) || k === mod.key)
    : ALL_KEYS.filter((k) => enabledSet.value.has(k) && k !== mod.key)
  if (!next.length) {
    error(tr('至少需要保留 1 个已启用模块'))
    return
  }
  busy.value = true
  try {
    await settings.patch({ enabled_modules: next })
    success(
      checked
        ? tr('已启用「{p0}」模块', { p0: mod.label })
        : tr('已关闭「{p0}」模块，原有数据已保留', { p0: mod.label })
    )
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = false
  }
}

async function restoreAll(): Promise<void> {
  if (busy.value || allEnabled.value) return
  busy.value = true
  try {
    await settings.patch({ enabled_modules: [...ALL_KEYS] })
    success(tr('已恢复启用全部 6 个模块'))
  } catch (cause) {
    error(errorMessage(cause))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="panel">
    <div class="sec-head">
      <h2>{{ $t('启用模块') }}</h2>
      <div class="modules-head-right">
        <span class="modules-count">{{ $t('已启用 {p0} / {p1}', { p0: enabledCount, p1: ALL_KEYS.length }) }}</span>
        <button
          v-if="!allEnabled"
          type="button"
          class="btn btn--ghost btn--sm"
          :disabled="busy"
          @click="restoreAll"
        >
          <RotateCcw :size="13" />
          <span>{{ $t('恢复全部启用') }}</span>
        </button>
      </div>
    </div>

    <p class="sec-desc">
      {{ $t('按自己的日常需要选择要在界面中显示的模块。关闭不常用的模块后，顶栏、全局搜索、设置页和归档助理会同步收起它，但已保存的数据和本地文件不会删除，随时可以重新打开。') }}
    </p>

    <div class="modules-list" role="list" :aria-label="$t('模块开关列表')">
      <article
        v-for="mod in MODULES"
        :key="mod.key"
        class="module-row"
        :class="{ 'module-row--off': !enabledSet.has(mod.key) }"
        role="listitem"
      >
        <div class="module-row__icon" aria-hidden="true">
          <component :is="mod.icon" :size="18" />
        </div>
        <div class="module-row__body">
          <div class="module-row__title">
            <strong>{{ mod.label }}</strong>
            <span v-if="isLastEnabled(mod.key)" class="module-row__lock">{{ $t('至少保留 1 个') }}</span>
            <span v-else-if="isLastVisibleUnderPrivacy(mod.key)" class="module-row__lock">{{ $t('隐私模式下唯一可见') }}</span>
          </div>
          <p>{{ mod.description }}</p>
        </div>
        <label
          class="switch module-row__switch"
          :title="
            isLastEnabled(mod.key)
              ? $t('至少需要保留 1 个已启用模块')
              : isLastVisibleUnderPrivacy(mod.key)
                ? $t('其余已启用模块均在隐私隐藏范围内，请先调整「隐私内容显示」')
                : undefined
          "
        >
          <input
            type="checkbox"
            :checked="enabledSet.has(mod.key)"
            :disabled="busy || isLockedEnabled(mod.key)"
            :aria-label="$t('启用{p0}模块', { p0: mod.label })"
            @change="toggleModule(mod, ($event.target as HTMLInputElement).checked)"
          />
          <span>{{ enabledSet.has(mod.key) ? $t('已启用') : $t('已关闭') }}</span>
        </label>
      </article>
    </div>

    <p class="sec-desc sec-desc--foot">
      {{ $t('提示：这里管理长期开启的功能模块；若只需临时避嫌隐藏部分分类、分组或在线来源，请使用「隐私内容显示」。') }}
    </p>
  </section>
</template>

<style scoped src="../settings.css"></style>
<style scoped>
.modules-head-right {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}
.modules-count {
  font-size: var(--fs-meta);
  color: var(--text-sub);
  font-variant-numeric: tabular-nums;
}
.modules-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 12px;
}
.module-row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 14px;
  border-radius: var(--radius-card);
  border: 1px solid var(--border);
  background: var(--bg-main);
  transition: opacity var(--t-fast) ease, border-color var(--t-fast) ease;
}
.module-row--off {
  opacity: 0.68;
}
.module-row__icon {
  flex: none;
  width: 34px;
  height: 34px;
  border-radius: var(--radius-btn);
  display: grid;
  place-items: center;
  background: var(--active-surface);
  color: var(--accent-ink, var(--accent));
}
.module-row--off .module-row__icon {
  background: var(--hover-surface);
  color: var(--text-faint);
}
.module-row__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.module-row__title {
  display: flex;
  align-items: center;
  gap: 8px;
}
.module-row__title strong {
  font-size: var(--fs-body);
  font-weight: 500;
  color: var(--text-main);
}
.module-row__lock {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--hover-surface);
  color: var(--text-sub);
}
.module-row__body p {
  margin: 0;
  font-size: var(--fs-meta);
  color: var(--text-sub);
  line-height: 1.55;
}
.module-row__switch {
  flex: none;
}
</style>
