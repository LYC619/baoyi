<script setup lang="ts">
import { errorMessage } from '@/utils'
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { BookOpen, Star, ExternalLink, FolderOpen } from 'lucide-vue-next'
import { workspace } from '@/utils/workspace-api'
import type { DocumentItem, DocumentCategory, DocumentCustomGroup, DocumentPatch } from '@/types/workspace'
import DocumentCover from './DocumentCover.vue'
import DocumentProgress from './DocumentProgress.vue'
import DocumentGroupSelect from './DocumentGroupSelect.vue'
import DocumentInsightPanel from './DocumentInsightPanel.vue'
import TagEditor from '@/components/ui/TagEditor.vue'

const props = defineProps<{ item: DocumentItem; categories: DocumentCategory[]; groups: DocumentCustomGroup[]; availableTags?: string[] }>()
const emit = defineEmits<{ open: []; updated: [] }>()
const draft = ref({ name: '', author: '', counterpart: '', issuedOn: '', expiresOn: '', notes: '' })
const tagsDraft = ref<string[]>([])
const error = ref(''), saving = ref(false), saved = ref(false)
const isArchive = computed(() => props.item.submodule === 'archive')
const canReadInline = computed(() => ['pdf', 'md', 'markdown', 'txt', 'png', 'jpg', 'jpeg'].includes(props.item.format))
let queue = Promise.resolve(), timer: ReturnType<typeof setTimeout> | undefined

watch(
  () => props.item.id,
  () => {
    draft.value = {
      name: props.item.name,
      author: props.item.author,
      counterpart: props.item.counterpart || '',
      issuedOn: props.item.issuedOn || '',
      expiresOn: props.item.expiresOn || '',
      notes: props.item.notes,
    }
    tagsDraft.value = [...props.item.tags]
    error.value = ''
  },
  { immediate: true }
)
watch(
  () => props.item.tags,
  (value) => {
    tagsDraft.value = [...value]
  }
)

function save(patch: DocumentPatch) {
  const id = props.item.id
  saving.value = true
  saved.value = false
  queue = queue
    .then(async () => {
      try {
        await workspace.documents.update(id, patch)
        error.value = ''
        emit('updated')
        saved.value = true
        clearTimeout(timer)
        timer = setTimeout(() => (saved.value = false), 1800)
      } catch (e) {
        error.value = errorMessage(e)
      }
    })
    .finally(() => (saving.value = false))
}

function saveField(key: 'name' | 'author' | 'counterpart' | 'issuedOn' | 'expiresOn' | 'notes') {
  if (draft.value[key] !== (props.item[key] || '')) {
    save({ [key]: draft.value[key] })
  }
}

const READ_STATE_TAGS = ['未读', '在读', '已读']

function saveTags(next: string[]) {
  const stateInNext = next.filter((t) => READ_STATE_TAGS.includes(t))
  let cleaned = next
  if (stateInNext.length > 1) {
    const prevState = new Set(tagsDraft.value.filter((t) => READ_STATE_TAGS.includes(t)))
    const preferred = stateInNext.find((t) => !prevState.has(t)) ?? stateInNext[stateInNext.length - 1]
    cleaned = next.filter((t) => !READ_STATE_TAGS.includes(t) || t === preferred)
  }
  tagsDraft.value = cleaned
  if (JSON.stringify(cleaned) !== JSON.stringify(props.item.tags)) save({ tags: cleaned })
}

async function action(kind: 'open' | 'reveal' | 'relocate') {
  try {
    await workspace.documents[kind](props.item.id)
    if (kind === 'relocate') emit('updated')
  } catch (e) {
    error.value = errorMessage(e)
  }
}

onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <div class="document-details-fields">
    <DocumentCover :item="item" size="detail" />
    <input
      v-model="draft.name"
      class="detail-title"
      :aria-label="$t('资料标题')"
      @blur="saveField('name')"
      @keydown.enter="($event.target as HTMLInputElement).blur()"
    />
    <div class="detail-meta-row">
      <select :value="item.type" :aria-label="$t('资料分类')" @change="save({ type: ($event.target as HTMLSelectElement).value })">
        <optgroup v-for="sub in (['reading', 'archive'] as const)" :key="sub" :label="sub === 'reading' ? $t('阅读') : $t('资料')">
          <option v-for="cat in categories.filter((c) => c.submodule === sub)" :key="cat.id" :value="cat.id">{{ cat.name }}</option>
        </optgroup>
      </select>
      <input
        v-if="!isArchive"
        v-model="draft.author"
        :aria-label="$t('资料作者')"
        :placeholder="$t('作者')"
        @blur="saveField('author')"
        @keydown.enter="($event.target as HTMLInputElement).blur()"
      />
      <input
        v-else
        v-model="draft.counterpart"
        :aria-label="$t('相关方或颁发机构')"
        :placeholder="$t('颁发机构或相关方')"
        @blur="saveField('counterpart')"
        @keydown.enter="($event.target as HTMLInputElement).blur()"
      />
    </div>
    <div v-if="isArchive" class="detail-dates-row">
      <label>{{ $t("签发 / 签订日期") }}<input v-model="draft.issuedOn" type="date" :aria-label="$t('签发或签订日期')" @change="saveField('issuedOn')" />
      </label>
      <label>{{ $t("有效期至") }}<input v-model="draft.expiresOn" type="date" :aria-label="$t('有效期至')" @change="saveField('expiresOn')" />
      </label>
    </div>
    <div class="detail-actions">
      <button v-if="canReadInline" class="ws-button primary" @click="emit('open')">
        <BookOpen :size="16" />{{ isArchive ? $t('查看资料') : $t('阅读') }}
      </button>
      <button v-else class="ws-button primary" :disabled="!item.available" @click="action('open')">
        <ExternalLink :size="16" />{{ $t("外部程序打开") }}</button>
      <button
        class="ws-icon"
        :title="item.favorite ? $t('取消收藏') : $t('收藏')"
        :aria-label="item.favorite ? $t('取消收藏') : $t('收藏')"
        :aria-pressed="!!item.favorite"
        @click="save({ favorite: !item.favorite })"
      >
        <Star :size="17" :fill="item.favorite ? 'currentColor' : 'none'" />
      </button>
      <button v-if="canReadInline" class="ws-icon" :title="$t('用外部应用打开')" :aria-label="$t('用外部应用打开')" @click="action('open')">
        <ExternalLink :size="17" />
      </button>
      <button class="ws-icon" :title="$t('在文件夹中显示')" :aria-label="$t('在文件夹中显示')" @click="action('reveal')">
        <FolderOpen :size="17" />
      </button>
    </div>
    <DocumentProgress v-if="item.readable" :item="item" />
    <DocumentInsightPanel :id="item.id" :categories="categories" :has-insight="Boolean(item.insight)" @updated="emit('updated')" />
    <button v-if="!item.available" class="ws-button" @click="action('relocate')">{{ $t("重新定位") }}</button>
    <label>{{ $t("分组") }}<DocumentGroupSelect
        :model-value="item.customGroupId || ''"
        :submodule="item.submodule || 'reading'"
        :category-id="item.type"
        :groups="groups"
        @update:model-value="save({ customGroupId: $event })"
        @created="emit('updated')"
      />
    </label>
    <div class="detail-tags-field">
      <span>{{ $t("标签") }}</span>
      <TagEditor
        :model-value="tagsDraft"
        compact
        :suggestions="availableTags || []"
        :aria-label="$t('资料标签')"
        :placeholder="$t('输入标签回车添加')"
        @update:model-value="saveTags"
      />
    </div>
    <label>{{ $t("备注") }}<textarea v-model="draft.notes" :aria-label="$t('资料备注')" :placeholder="$t('添加备注…')" rows="3" @blur="saveField('notes')" />
    </label>
    <small class="save-state" role="status">{{ saving ? $t('正在保存…') : saved ? $t('已保存') : '' }}</small>
    <p v-if="error" class="ws-error" role="alert">{{ $systemMessage(error) }}</p>
  </div>
</template>

<style scoped>
.document-details-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.detail-title {
  font-size: 18px !important;
  font-weight: 650;
  background: transparent !important;
  border-color: transparent !important;
  padding: 3px 0 !important;
  width: 100%;
}
.detail-title:focus {
  border-color: var(--accent) !important;
}
.detail-meta-row,
.detail-dates-row {
  display: grid;
  grid-template-columns: minmax(85px, 1fr) minmax(100px, 1.4fr);
  gap: 8px;
}
.detail-dates-row {
  grid-template-columns: 1fr 1fr;
}
.detail-meta-row input,
.detail-meta-row select,
.detail-dates-row input {
  width: 100%;
  min-width: 0;
}
.detail-actions {
  display: flex;
  align-items: center;
  gap: 7px;
}
.detail-actions .primary {
  flex: 1;
  justify-content: center;
}
.document-details-fields label {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--text-sub);
}
textarea {
  resize: vertical;
}
.save-state {
  min-height: 15px;
  color: var(--text-muted);
}
</style>
