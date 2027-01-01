<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { errorMessage } from '@/utils'
import { computed, onMounted, ref } from 'vue'
import { FolderOpen, FolderSearch, FilePlus2, Globe, Check } from 'lucide-vue-next'
import { useToast } from '@/composables/useToast'
import { useProjectStore } from '@/stores/project'
import ProjectDialog from './ProjectDialog.vue'
import TagEditor from '@/components/ui/TagEditor.vue'
import { type ProjectImportPreview, type ProjectSource, type ProjectItem } from '@/types/project'

const store = useProjectStore()
const { success, error: toastError } = useToast()
const props = defineProps<{ initialPaths?: string[] }>()
const emit = defineEmits<{ close: []; imported: [] }>()
const busy = ref(false)
const error = ref('')
const preview = ref<ProjectImportPreview | null>(null)
const result = ref('')
const webMode = ref(false)
const webForm = ref({ url: '', name: '', category: '参考项目', source: 'third-party' as ProjectSource, group: '', summary: '' })
const webTags = ref<string[]>([])
const selected = ref<Array<{ index: number; checked: boolean; name: string; category: string; source: ProjectSource; mergeInto: string }>>([])
const count = computed(() => selected.value.filter((s) => s.checked).length)
const existing = ref<ProjectItem[]>([])
const suggestedTags = computed(() => [...new Set(store.items.flatMap((i) => i.tags || []))])
const derivedWebName = computed(() => {
  const raw = webForm.value.url.trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    const host = parsed.hostname.replace(/^www\./i, '')
    const segments = parsed.pathname.split('/').filter(Boolean)
    if (['github.com', 'gitlab.com', 'gitee.com', 'codeberg.org', 'bitbucket.org'].includes(host.toLowerCase()) && segments.length >= 2) {
      return `${segments[0]}/${segments[1].replace(/\.git$/i, '')}`
    }
    return segments.length ? segments[segments.length - 1].replace(/\.git$/i, '') : host
  } catch {
    return ''
  }
})

onMounted(async () => {
  void store.refresh()
  try {
    existing.value = await window.baoyi.project.list()
  } catch (cause) {
    toastError(errorMessage(cause))
  }
  if (props.initialPaths?.length) await scan('single', props.initialPaths)
})

function toggleAll() {
  const value = !selected.value.every((s) => s.checked)
  selected.value.forEach((s) => (s.checked = value))
}

function openWebForm() {
  preview.value = null
  selected.value = []
  error.value = ''
  result.value = ''
  webMode.value = true
  if (!store.categories.includes(webForm.value.category)) {
    webForm.value.category = store.categories.includes('参考项目') ? '参考项目' : store.categories[0] || '参考项目'
  }
}

async function scan(mode: 'single' | 'discover' | 'file', droppedRoots?: string[]) {
  webMode.value = false
  busy.value = true
  error.value = ''
  result.value = ''
  try {
    const preferences = await window.baoyi.project.preferences()
    const value = await window.baoyi.project.prepareImport(mode, droppedRoots)
    if (value) {
      preview.value = value
      selected.value = value.items.map((i, index) => ({
        index,
        checked: mode !== 'discover' || i.suggested,
        name: i.name,
        category: i.category,
        source: i.source === 'unknown' ? preferences.defaultSource : i.source,
        mergeInto: ''
      }))
    }
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    busy.value = false
  }
}

async function save() {
  if (busy.value || !preview.value || !count.value) return
  busy.value = true
  error.value = ''
  try {
    const value = await window.baoyi.project.confirmImport(
      preview.value!.token,
      selected.value
        .filter((s) => s.checked)
        .map((s) => ({
          index: s.index,
          name: s.name,
          category: s.category,
          source: s.source,
          ...(s.mergeInto.startsWith('existing:')
            ? { existingId: s.mergeInto.slice(9) }
            : s.mergeInto !== ''
              ? { mergeInto: Number(s.mergeInto) }
              : {})
        }))
    )
    if (value.imported) success(tr('项目已添加到项目库'))
    emit('imported')
    if (value.errors.length || value.warnings?.length) {
      result.value = tr('已导入 {p0} 个项目', { p0: value.imported })
      error.value = [...value.errors, ...(value.warnings || [])].join('\n')
      preview.value = null
    } else {
      emit('close')
    }
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    busy.value = false
  }
}

async function saveWeb() {
  if (busy.value || !webForm.value.url.trim()) return
  busy.value = true
  error.value = ''
  try {
    await window.baoyi.project.createWeb({
      url: webForm.value.url.trim(),
      name: webForm.value.name.trim() || undefined,
      category: webForm.value.category,
      source: webForm.value.source,
      group: webForm.value.group.trim() || undefined,
      summary: webForm.value.summary.trim() || undefined,
      tags: [...webTags.value]
    })
    success(tr('网页参考项目已添加'))
    emit('imported')
    emit('close')
  } catch (e) {
    error.value = errorMessage(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <ProjectDialog :title="$t('添加项目')" :busy="busy" wide @close="emit('close')">
    <p class="pj-muted">{{ $t('选一个本地项目目录，或先用 GitHub / 网页链接建参考卡片，日后随时可绑定本地源码。') }}</p>
    <div class="pj-import-options">
      <button :disabled="busy" @click="scan('single')">
        <FolderOpen /><strong>{{ $t('导入一个项目') }}</strong><span>{{ $t('已有清晰的项目目录') }}</span>
      </button>
      <button :disabled="busy" @click="scan('discover')">
        <FolderSearch /><strong>{{ $t('从目录发现项目') }}</strong><span>{{ $t('多个小项目放在一起') }}</span>
      </button>
      <button :disabled="busy" @click="scan('file')">
        <FilePlus2 /><strong>{{ $t('从文件建立项目') }}</strong><span>{{ $t('从一份文稿或脚本开始') }}</span>
      </button>
      <button :class="{ active: webMode }" :disabled="busy" @click="openWebForm()">
        <Globe /><strong>{{ $t('添加网页参考') }}</strong><span>{{ $t('GitHub 仓库或文档网址，免先克隆') }}</span>
      </button>
    </div>
    <p v-if="busy" role="status">{{ $t('正在处理，请稍候…') }}</p>
    <p v-if="result">{{ result }}</p>
    <p v-if="error" class="pj-error" role="alert">{{ $systemMessage(error) }}</p>

    <form v-if="webMode" id="project-web-import" class="pj-web-form" @submit.prevent="saveWeb">
      <label class="pj-field">
        {{ $t('仓库或参考网址') }}
        <input
          v-model="webForm.url"
          type="url"
          required
          maxlength="1000"
          :disabled="busy"
          :placeholder="$t('例如：https://github.com/owner/repo')"
        />
      </label>
      <label class="pj-field">
        {{ $t('项目名称（选填）') }}
        <input
          v-model="webForm.name"
          maxlength="160"
          :disabled="busy"
          :placeholder="derivedWebName ? $t('留空自动命名为：{p0}', { p0: derivedWebName }) : $t('留空将根据网址自动识别名称')"
        />
      </label>
      <div class="pj-form-pair">
        <label class="pj-field">
          {{ $t('类型') }}
          <select v-model="webForm.category" :aria-label="$t('网页参考类型')" :disabled="busy">
            <option v-for="c in store.categories" :key="c">{{ c }}</option>
          </select>
        </label>
        <label class="pj-field">
          {{ $t('来源') }}
          <select v-model="webForm.source" :aria-label="$t('网页参考来源')" :disabled="busy">
            <option value="third-party">{{ $t('第三方项目') }}</option>
            <option value="self">{{ $t('自己建立') }}</option>
            <option value="mixed">{{ $t('混合来源') }}</option>
            <option value="unknown">{{ $t('来源未标记') }}</option>
          </select>
        </label>
      </div>
      <div class="pj-form-pair">
        <label class="pj-field">
          {{ $t('分组') }}
          <input v-model="webForm.group" maxlength="100" :disabled="busy" :placeholder="$t('例如：前端参考、工具灵感')" />
        </label>
        <div class="pj-field">
          <span>{{ $t('标签') }}</span>
          <TagEditor v-model="webTags" compact :disabled="busy" :suggestions="suggestedTags" :placeholder="$t('输入标签回车添加')" />
        </div>
      </div>
      <label class="pj-field">
        {{ $t('简介') }}
        <textarea
          v-model="webForm.summary"
          rows="2"
          maxlength="4000"
          :disabled="busy"
          :placeholder="$t('一句话记录这个参考项目值得借鉴之处…')"
        />
      </label>
    </form>

    <template v-if="preview">
      <div class="pj-preview-title">
        <span class="pj-path">{{ preview.root }}</span>
        <button class="pj-button" :disabled="busy" @click="toggleAll()">{{ $t('切换全选') }}</button>
      </div>
      <p class="pj-muted">
        {{
          $t('选中 {p0} / {p1} 项。合并为一个项目时，第一个项目的主目录作为移动范围，其余位置作为关联入口。', {
            p0: count,
            p1: selected.length
          })
        }}
      </p>
      <div v-if="!selected.length" class="pj-empty">{{ $t('没有找到候选，可使用“导入一个项目”手动登记此目录。') }}</div>
      <div class="pj-candidates">
        <article v-for="s in selected" :key="s.index" class="pj-candidate">
          <input v-model="s.checked" type="checkbox" :aria-label="$t('选择 ') + s.name" :disabled="busy" />
          <div class="pj-candidate-fields">
            <input v-model="s.name" :aria-label="$t('候选项目名称')" maxlength="160" :disabled="busy" />
            <span class="pj-path">{{ preview.items[s.index].path }}</span>
            <small>
              {{ preview.items[s.index].evidence }}
              <span v-if="!preview.items[s.index].suggested">{{ $t('· 待归属资料') }}</span>
            </small>
            <div class="pj-inline">
              <select v-model="s.category" :aria-label="$t('候选分类')" :disabled="busy">
                <option v-for="c in store.categories" :key="c">{{ c }}</option>
              </select>
              <select v-model="s.source" :aria-label="$t('候选来源')" :disabled="busy">
                <option value="unknown">{{ $t('来源未标记') }}</option>
                <option value="self">{{ $t('自己建立') }}</option>
                <option value="third-party">{{ $t('第三方项目') }}</option>
                <option value="mixed">{{ $t('混合来源') }}</option>
              </select>
              <select v-model="s.mergeInto" :aria-label="$t('项目合并目标')" :disabled="busy">
                <option value="">{{ $t('作为独立项目') }}</option>
                <option v-for="project in existing" :key="project.id" :value="'existing:' + project.id">
                  {{ $t('加入已有项目：{p0}', { p0: project.name }) }}
                </option>
                <option
                  v-for="other in selected.filter((x) => x.index !== s.index && x.checked && x.mergeInto === '')"
                  :key="other.index"
                  :value="String(other.index)"
                >
                  {{ $t('关联到 {p0}', { p0: other.name }) }}
                </option>
              </select>
            </div>
          </div>
        </article>
      </div>
    </template>

    <template #footer>
      <button class="pj-button" :disabled="busy" @click="emit('close')">{{ $t('取消') }}</button>
      <button
        v-if="webMode"
        form="project-web-import"
        type="submit"
        class="pj-button pj-primary"
        :disabled="busy || !webForm.url.trim()"
      >
        <Check :size="16" />{{ $t('保存网页参考') }}
      </button>
      <button v-else class="pj-button pj-primary" :disabled="busy || !preview || !count" @click="save">
        <Check :size="16" />{{ $t('导入所选项目') }}
      </button>
    </template>
  </ProjectDialog>
</template>
