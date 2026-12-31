<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue'
import { Copy, Loader2, RefreshCw, Smartphone, X } from 'lucide-vue-next'
import { tr } from '@/i18n/index.ts'
import { useToast } from '@/composables/useToast'
import { useSettingsStore } from '@/stores/settings'
import { errorMessage } from '@/utils'
import { renderQrCodeSvg } from '@/utils/qrcode-svg'
import type { LanWatchStatus } from '../../../electron/services/network/lan-media-server'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const titleId = useId()
const dialogEl = ref<HTMLDialogElement | null>(null)
const settings = useSettingsStore()
const { success, error } = useToast()

const busy = ref(false)
const status = ref<LanWatchStatus | null>(null)
const selectedIp = ref('')
const allowHentai = ref(false)
const pinInput = ref('')
let pressedOutside = false

const qrSvg = computed(() => {
  if (!status.value?.running || !status.value.url) return ''
  try {
    return renderQrCodeSvg(status.value.url, 3, tr('手机扫码地址二维码'))
  } catch {
    return ''
  }
})

function syncLocalState(next: LanWatchStatus): void {
  status.value = next
  selectedIp.value = next.selectedIp
  allowHentai.value = next.allowHentai
}

async function refreshStatus(): Promise<void> {
  try {
    syncLocalState(await window.baoyi.video.lanWatch.status())
  } catch (err) {
    error(errorMessage(err))
  }
}

async function startService(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    const next = await window.baoyi.video.lanWatch.start({
      selectedIp: selectedIp.value || undefined,
      allowHentai: allowHentai.value,
      pin: pinInput.value.trim()
    })
    syncLocalState(next)
    success(tr('手机同看已开启，同一 Wi-Fi 下扫码即可零流量观看'))
  } catch (err) {
    error(errorMessage(err))
  } finally {
    busy.value = false
  }
}

async function stopService(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    syncLocalState(await window.baoyi.video.lanWatch.stop())
    success(tr('手机同看服务已关闭'))
  } catch (err) {
    error(errorMessage(err))
  } finally {
    busy.value = false
  }
}

async function updateIpOrPrivacy(): Promise<void> {
  if (!status.value?.running || busy.value) return
  busy.value = true
  try {
    syncLocalState(
      await window.baoyi.video.lanWatch.configure({
        selectedIp: selectedIp.value,
        allowHentai: allowHentai.value
      })
    )
  } catch (err) {
    error(errorMessage(err))
    await refreshStatus()
  } finally {
    busy.value = false
  }
}

async function savePin(clear = false): Promise<void> {
  if (busy.value) return
  if (!clear && !pinInput.value.trim()) { error(tr('请填写新口令，或选择清除口令')); return }
  busy.value = true
  try {
    const clean = pinInput.value.trim()
    if (status.value?.running) {
      syncLocalState(await window.baoyi.video.lanWatch.configure({ pin: clean }))
    }
    success(clean ? tr('手机访问口令已更新') : tr('已取消访问口令，扫码可直接进入'))
  } catch (err) {
    error(errorMessage(err))
  } finally {
    busy.value = false
  }
}

async function clearPin(): Promise<void> {
  pinInput.value = ''
  await savePin(true)
}

async function rotateLink(): Promise<void> {
  if (!status.value?.running || busy.value) return
  busy.value = true
  try {
    syncLocalState(await window.baoyi.video.lanWatch.configure({ rotateToken: true }))
    success(tr('已生成新的访问链接，旧二维码立即失效'))
  } catch (err) {
    error(errorMessage(err))
  } finally {
    busy.value = false
  }
}

async function copyUrl(): Promise<void> {
  if (!status.value?.url) return
  await window.baoyi.app.copyText(status.value.url)
  success(tr('已复制手机同看链接'))
}

function closeDialog(): void {
  dialogEl.value?.close()
}

function isOutside(e: PointerEvent): boolean {
  const el = dialogEl.value
  if (!el) return false
  const r = el.getBoundingClientRect()
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
}

function onPointerDown(e: PointerEvent): void {
  if ('closedBy' in HTMLDialogElement.prototype) return
  pressedOutside = isOutside(e)
}

function onPointerUp(e: PointerEvent): void {
  if ('closedBy' in HTMLDialogElement.prototype) return
  if (pressedOutside && isOutside(e)) closeDialog()
  pressedOutside = false
}

watch(
  () => props.open,
  async (val) => {
    await nextTick()
    const el = dialogEl.value
    if (!el) return
    if (val) {
      await refreshStatus()
      if (!el.open) el.showModal()
    } else if (el.open) {
      el.close()
    }
  },
  { immediate: true }
)

onMounted(() => {
  if (props.open) void refreshStatus()
})
</script>

<template>
  <dialog
    ref="dialogEl"
    class="mobile-watch-dialog"
    v-bind="{ closedby: 'any' } as any"
    :aria-labelledby="titleId"
    @close="emit('close')"
    @pointerdown="onPointerDown"
    @pointerup="onPointerUp"
  >
    <div class="mw-head">
      <div class="mw-title-wrap">
        <Smartphone :size="18" class="mw-icon" />
        <h1 :id="titleId">{{ $t('手机同看') }}</h1>
        <span v-if="status?.running" class="mw-pill mw-pill--on">{{ $t('运行中 · 0 流量局域网直连') }}</span>
      </div>
      <button type="button" class="mw-close" :aria-label="$t('关闭')" @click="closeDialog">
        <X :size="16" />
      </button>
    </div>

    <div v-if="!status?.running" class="mw-idle">
      <p class="mw-desc">
        {{ $t('开启后，手机与电脑连接同一 Wi-Fi（或电脑开启移动热点），扫码即可浏览影视海报墙，并一键拉起安卓 MX Player 硬解播放与同步观看状态，全程不消耗手机流量。') }}
      </p>
      <div class="mw-idle-opts">
        <label v-if="!settings.settings.hide_hentai" class="mw-check">
          <input v-model="allowHentai" type="checkbox" />
          <span>{{ $t('允许手机端查看里番分区') }}</span>
        </label>
        <label class="mw-field">
          <span>{{ $t('手机访问口令（可选）') }}</span>
          <input
            v-model="pinInput"
            class="mw-input mono"
            type="password"
            maxlength="16"
            :placeholder="$t('留空则扫码直进；可设 6–16 位口令')"
          />
        </label>
      </div>
      <div class="mw-idle-actions">
        <button type="button" class="btn btn--primary" autofocus :disabled="busy" @click="startService">
          <Loader2 v-if="busy" :size="15" class="spin" />
          {{ $t('开启手机同看') }}
        </button>
      </div>
    </div>

    <div v-else class="mw-active">
      <div class="mw-qr-col">
        <div class="mw-qr-box" v-html="qrSvg"></div>
        <span class="mw-qr-caption">{{ $t('手机浏览器或相机扫码打开') }}</span>
      </div>

      <div class="mw-ctrl-col">
        <label class="mw-field">
          <span>{{ $t('局域网网卡地址') }}</span>
          <select v-model="selectedIp" class="mw-input mono" :disabled="busy" @change="updateIpOrPrivacy">
            <option v-for="addr in status.addresses" :key="addr.ip" :value="addr.ip">
              {{ addr.ip }} · {{ addr.name }}{{ addr.preferred ? $t('（推荐）') : '' }}
            </option>
            <option v-if="!status.addresses.length" value="127.0.0.1">127.0.0.1</option>
          </select>
        </label>

        <div class="mw-field">
          <span>{{ $t('访问地址') }}</span>
          <div class="mw-url-row">
            <input class="mw-input mono mw-url-input" :value="status.url" readonly />
            <button type="button" class="btn btn--subtle" :title="$t('复制链接')" @click="copyUrl">
              <Copy :size="14" /> {{ $t('复制') }}
            </button>
            <button type="button" class="btn btn--ghost" :disabled="busy" :title="$t('重置随机访问令牌，旧二维码立即失效')" @click="rotateLink">
              <RefreshCw :size="14" /> {{ $t('更换链接') }}
            </button>
          </div>
        </div>

        <label v-if="!settings.settings.hide_hentai" class="mw-check">
          <input v-model="allowHentai" type="checkbox" :disabled="busy" @change="updateIpOrPrivacy" />
          <span>{{ $t('允许手机端查看里番分区') }}</span>
        </label>

        <div class="mw-field">
          <span>
            {{ $t('手机访问口令') }}
            <em v-if="status.hasPin" class="mw-pin-tag">{{ $t('已启用保护') }}</em>
          </span>
          <div class="mw-url-row">
            <input
              v-model="pinInput"
              class="mw-input mono"
              type="password"
              maxlength="16"
              :placeholder="status.hasPin ? $t('输入 6–16 位新口令可更换') : $t('留空为无口令；可设 6–16 位')"
            />
            <button type="button" class="btn btn--subtle" :disabled="busy" @click="savePin()">
              {{ $t('更新口令') }}
            </button>
            <button v-if="status.hasPin" type="button" class="btn btn--ghost" :disabled="busy" @click="clearPin">
              {{ $t('清除口令') }}
            </button>
          </div>
        </div>

        <div class="mw-stop-row">
          <button type="button" class="btn btn--ghost" :disabled="busy" @click="stopService">
            {{ $t('停止手机同看服务') }}
          </button>
        </div>
      </div>
    </div>

    <div class="mw-foot">
      <p>{{ $t('MX Player 配合说明：手机端打开作品后点击「MX 播放器打开」，即可直接调用安卓 MX Player 硬解拖动、手势倍速与挂载同目录字幕；看完在页面点一下「标为已看」，电脑端即刻同步。') }}</p>
      <p>{{ $t('若手机扫码后无法连接，请确认两台设备处于同一无线网，并在 Windows 防火墙弹窗中勾选允许「专用网络」。') }}</p>
    </div>
  </dialog>
</template>

<style scoped>
.mobile-watch-dialog {
  width: min(680px, calc(100vw - 32px));
  max-height: calc(100vh - 40px);
  margin: auto;
  padding: 20px 22px;
  border: 1px solid var(--card-border, var(--divider));
  border-radius: var(--radius-card, 12px);
  background: var(--bg-card);
  color: var(--text-main);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
}
.mobile-watch-dialog:modal {
  overscroll-behavior: contain;
}
.mobile-watch-dialog::backdrop {
  background: var(--overlay);
  backdrop-filter: blur(3px);
  overflow: hidden;
  overscroll-behavior: contain;
}
.mw-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--divider);
}
.mw-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.mw-title-wrap h1 {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}
.mw-icon {
  color: var(--accent-ink);
}
.mw-pill {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
}
.mw-pill--on {
  background: color-mix(in srgb, var(--success) 16%, transparent);
  color: var(--success);
}
.mw-close {
  width: 30px;
  height: 30px;
  border-radius: var(--radius-btn);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-sub);
}
.mw-close:hover {
  background: var(--active-surface);
  color: var(--text-main);
}
.mw-idle {
  padding: 16px 0 8px;
}
.mw-desc {
  margin: 0 0 14px;
  font-size: var(--fs-body);
  line-height: 1.65;
  color: var(--text-sub);
}
.mw-idle-opts {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 16px;
}
.mw-idle-actions {
  display: flex;
  gap: 10px;
}
.mw-active {
  display: grid;
  grid-template-columns: 184px minmax(0, 1fr);
  gap: 20px;
  padding: 18px 0 12px;
  align-items: start;
}
.mw-qr-col {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.mw-qr-box {
  width: 176px;
  height: 176px;
  padding: 8px;
  border-radius: 10px;
  background: #ffffff;
  border: 1px solid var(--divider);
}
.mw-qr-box :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
.mw-qr-caption {
  font-size: 12px;
  color: var(--text-sub);
  text-align: center;
}
.mw-ctrl-col {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.mw-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: var(--fs-tag);
  color: var(--text-sub);
}
.mw-pin-tag {
  font-style: normal;
  margin-left: 6px;
  color: var(--success);
}
.mw-input {
  height: 34px;
  padding: 0 10px;
  border-radius: var(--radius-input);
  border: 1px solid var(--divider);
  background: var(--bg-main);
  color: var(--text-main);
  font-size: var(--fs-body);
  min-width: 0;
}
.mw-url-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.mw-url-row .mw-input {
  flex: 1;
  min-width: 150px;
}
.mw-url-input {
  font-size: 12px;
}
.mw-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-body);
  color: var(--text-main);
  cursor: pointer;
}
.mw-stop-row {
  padding-top: 4px;
}
.mw-foot {
  margin-top: 10px;
  padding-top: 12px;
  border-top: 1px solid var(--divider);
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-sub);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mw-foot p {
  margin: 0;
}
.mono {
  font-family: var(--font-mono);
}
.spin {
  animation: mw-spin 0.9s linear infinite;
}
@keyframes mw-spin {
  to { transform: rotate(360deg); }
}
@media (max-width: 600px) {
  .mw-active {
    grid-template-columns: 1fr;
  }
  .mw-qr-col {
    margin: 0 auto;
  }
}
</style>
