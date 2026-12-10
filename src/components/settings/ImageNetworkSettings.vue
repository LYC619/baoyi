<script setup lang="ts">
import { tr } from '../../i18n/index.ts'
import { onMounted, ref, watch } from 'vue'
import { Loader2, RefreshCw } from 'lucide-vue-next'
import { useToast } from '@/composables/useToast'
import { useSettingsStore } from '@/stores/settings'
import { errorMessage } from '@/utils'
import { parseProxyInput, serializeProxyInput, type ProxyInput } from '../../../electron/services/network/proxy-rules'

const settings = useSettingsStore()
const { success, error } = useToast()

type ProxyMode = ProxyInput['mode']

const proxyMode = ref<ProxyMode>('direct')
const proxyHost = ref('127.0.0.1')
const proxyPort = ref(7890)
const proxyRules = ref(settings.settings.image_proxy ?? '')
const builtinHosts = ref(settings.settings.image_builtin_hosts !== false)
const customIps = ref(settings.settings.builtin_custom_ips ?? '')
const poolRefreshing = ref(false)
const poolSummary = ref<{ ips: readonly string[]; jmApiHosts: string[]; updatedAt: number } | null>(null)
const checking = ref(false)
const saving = ref(false)
const statusResult = ref<{ ok: boolean; message: string } | null>(null)

function loadForm(raw: string): void {
  proxyRules.value = raw
  try {
    const parsed = parseProxyInput(raw)
    proxyMode.value = parsed.mode
    if (parsed.mode === 'http' || parsed.mode === 'socks5') {
      proxyHost.value = parsed.host
      proxyPort.value = parsed.port
    }
  } catch {
    proxyMode.value = 'custom'
  }
}

async function checkStatus(): Promise<void> {
  checking.value = true
  try {
    const s = await window.baoyi.settings.imageProxyStatus()
    poolSummary.value = { ips: s.ips, jmApiHosts: s.jmApiHosts, updatedAt: s.updatedAt }
    const rules = s.rules === '' ? tr('（直连）') : s.rules
    statusResult.value = {
      ok: true,
      message: tr('当前规则：{p0}　·　实际出口：{p1}', { p0: rules, p1: s.resolved })
    }
  } catch (err) {
    statusResult.value = {
      ok: false,
      message: tr('查询代理状态失败：{p0}', { p0: errorMessage(err) })
    }
  } finally {
    checking.value = false
  }
}

async function saveProxy(): Promise<void> {
  if (saving.value) return
  let input: ProxyInput
  if (proxyMode.value === 'direct') input = { mode: 'direct' }
  else if (proxyMode.value === 'system') input = { mode: 'system' }
  else if (proxyMode.value === 'custom') {
    const raw = proxyRules.value.trim()
    if (!raw) {
      error(tr('自定义代理规则不能为空'))
      return
    }
    try {
      input = parseProxyInput(raw)
    } catch (err) {
      error(errorMessage(err))
      return
    }
  } else {
    const host = proxyHost.value.trim()
    const port = Number(proxyPort.value)
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      error(tr('请输入有效的代理主机和端口（1-65535）'))
      return
    }
    input = { mode: proxyMode.value, host, port }
  }

  saving.value = true
  try {
    const serialized = serializeProxyInput(input)
    await settings.patch({ image_proxy: serialized })
    await window.baoyi.comic.saveDefaults({ mode: 'builtin' }).catch(() => { /* best-effort */ })
    proxyRules.value = serialized
    success(input.mode === 'direct' ? tr('图片代理已切回直连') : tr('图片代理配置已保存'))
    await checkStatus()
  } catch (err) {
    error(errorMessage(err))
  } finally {
    saving.value = false
  }
}

async function toggleBuiltinHosts(): Promise<void> {
  try {
    await settings.patch({ image_builtin_hosts: builtinHosts.value })
    success(tr('漫画线路设置已保存，重新启动抱一后完全生效。'))
    await checkStatus()
  } catch (err) {
    error(errorMessage(err))
  }
}

function formatPoolTime(ts = 0): string {
  if (!ts) return tr('使用内置默认节点（满 24 小时或线路变更时自动更新）')
  return new Date(ts).toLocaleString('sv')
}

async function saveCustomIps(): Promise<void> {
  try {
    await settings.patch({ builtin_custom_ips: customIps.value.trim() })
    success(customIps.value.trim() ? tr('已保存优选 Cloudflare 节点') : tr('已清空自定义优选节点，恢复使用自动池'))
    await checkStatus()
  } catch (err) {
    error(errorMessage(err))
  }
}

async function refreshPool(): Promise<void> {
  if (poolRefreshing.value) return
  poolRefreshing.value = true
  try {
    const res = await window.baoyi.settings.refreshBuiltinPool('all')
    Object.assign(settings.settings, res.settings)
    if (res.cloudflareOk && res.jmOk) {
      success(tr('已更新 {p0} 个可用节点（最快 {p1} · {p2}ms）及 {p3} 个漫画镜像域名', { p0: res.cloudflareIps.length, p1: res.fastestIp, p2: res.fastestLatencyMs, p3: res.jmApiHosts.length }))
    } else if (res.cloudflareOk) {
      success(tr('已更新 {p0} 个可用节点（最快 {p1} · {p2}ms）', { p0: res.cloudflareIps.length, p1: res.fastestIp, p2: res.fastestLatencyMs }))
    } else {
      success(tr('已同步 {p0} 个最新漫画镜像域名', { p0: res.jmApiHosts.length }))
    }
    await checkStatus()
  } catch (err) {
    error(errorMessage(err))
  } finally {
    poolRefreshing.value = false
  }
}

loadForm(settings.settings.image_proxy ?? '')
watch(() => settings.settings.image_proxy, (val) => loadForm(val ?? ''))
watch(() => settings.settings.image_builtin_hosts, (val) => { builtinHosts.value = val !== false })
watch(() => settings.settings.builtin_custom_ips, (val) => { customIps.value = val ?? '' })
onMounted(() => {
  if (!settings.settings.hide_hentai) void checkStatus()
})
</script>

<template>
  <section class="ws-card ws-form image-network">
    <template v-if="settings.settings.hide_hentai">
      <h2>{{ $t('网络与代理') }}</h2>
      <p class="ws-muted">{{ $t('当前已开启内容隐藏设置。恢复显示后，可在此配置图片在线来源的连接与代理。') }}</p>
    </template>
    <template v-else>
      <h2>{{ $t('在线漫画网络与代理') }}</h2>
      <p class="ws-muted">{{ $t('独立控制图片模块内在线漫画（哔咔与 JM）的列表浏览、封面加载与章节下载，不影响软件、文库或影视模块。') }}</p>

      <label>
        {{ $t('代理模式') }}
        <select v-model="proxyMode" :disabled="saving">
          <option value="direct">{{ $t('直连（配合内置免污染连接）') }}</option>
          <option value="system">{{ $t('跟随系统代理') }}</option>
          <option value="http">{{ $t('HTTP 代理') }}</option>
          <option value="socks5">{{ $t('SOCKS5 代理') }}</option>
          <option value="custom">{{ $t('自定义规则') }}</option>
        </select>
      </label>

      <div v-if="proxyMode === 'http' || proxyMode === 'socks5'" class="network-row">
        <label class="network-grow">
          {{ $t('代理主机') }}
          <input
            v-model="proxyHost"
            class="mono"
            placeholder="127.0.0.1"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            :disabled="saving"
          />
        </label>
        <label class="network-port">
          {{ $t('端口') }}
          <input v-model.number="proxyPort" class="mono" type="number" min="1" max="65535" :disabled="saving" />
        </label>
      </div>

      <label v-if="proxyMode === 'custom'">
        {{ $t('代理规则') }}
        <input
          v-model="proxyRules"
          class="mono"
          placeholder="https=socks5://127.0.0.1:7890;http=direct://"
          autocorrect="off"
          autocapitalize="none"
          spellcheck="false"
          :disabled="saving"
        />
      </label>

      <div class="ws-toolbar">
        <button type="button" class="ws-button primary" :disabled="saving" @click="saveProxy">
          {{ $t('保存代理配置') }}
        </button>
        <button type="button" class="ws-button" :disabled="checking || saving" @click="checkStatus">
          <Loader2 v-if="checking" :size="14" class="spin" />
          {{ $t('查看生效情况') }}
        </button>
      </div>

      <p v-if="statusResult" :class="statusResult.ok ? 'ws-muted' : 'ws-error'" role="status">
        {{ $systemMessage(statusResult.message) }}
      </p>

      <div class="builtin-box">
        <div class="builtin-head" :class="{ 'builtin-head--off': !builtinHosts }">
          <span class="status-dot"></span>
          <span>{{ $t('内置免污染连接') }}</span>
          <label class="builtin-switch">
            <input v-model="builtinHosts" type="checkbox" @change="toggleBuiltinHosts" />
            <span>{{ builtinHosts ? $t('已开启') : $t('已关闭') }}</span>
          </label>
        </div>
        <p class="ws-muted">
          {{ $t('直连模式下自动通过内置 Cloudflare 地址池与活跃镜像连接哔咔和 JM，绕开常见系统 DNS 污染，通常无需额外开启代理软件。若已指定上方 HTTP / SOCKS5 代理，则优先按所选代理转发。') }}
        </p>
        <p v-if="poolSummary" class="ws-muted">
          {{ $t('当前 Cloudflare 节点：') }}<span class="mono">{{ poolSummary.ips.join(', ') }}</span>
        </p>
        <p v-if="poolSummary?.jmApiHosts?.length" class="ws-muted">
          {{ $t('当前 JM 镜像域名：') }}<span class="mono">{{ poolSummary.jmApiHosts.join(', ') }}</span>
        </p>
        <p class="ws-muted">
          {{ $t('最近更新：') }}<span class="mono">{{ formatPoolTime(poolSummary?.updatedAt || settings.settings.builtin_pool_updated_at) }}</span>
        </p>
        <div class="network-row" style="margin-top: 8px; align-items: flex-end">
          <label class="network-grow">
            {{ $t('补充优选 Cloudflare IP（可选）') }}
            <input
              v-model="customIps"
              class="mono"
              :placeholder="$t('多个公网 IPv4 用逗号分隔，优先尝试')"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
            />
          </label>
          <button type="button" class="ws-button" @click="saveCustomIps">{{ $t('保存优选 IP') }}</button>
          <button type="button" class="ws-button" :disabled="poolRefreshing" @click="refreshPool">
            <Loader2 v-if="poolRefreshing" :size="14" class="spin" />
            <RefreshCw v-else :size="14" />
            {{ $t('测速刷新节点与域名') }}
          </button>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.image-network h2 {
  font-size: 18px;
  margin: 0 0 8px;
}
.network-row {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
.network-grow {
  flex: 1;
  min-width: 180px;
}
.network-port {
  width: 120px;
}
.mono {
  font-family: var(--font-mono);
}
.builtin-box {
  margin-top: 8px;
  padding: 12px 14px;
  border: 1px solid var(--divider);
  border-radius: var(--radius-input);
  background: var(--active-surface);
}
.builtin-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  color: var(--success);
  font-size: var(--fs-tag);
  font-weight: 600;
}
.builtin-head--off {
  color: var(--text-faint);
}
.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.builtin-switch {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 400;
  color: var(--text-main);
  cursor: pointer;
}
.spin {
  animation: net-spin 1s linear infinite;
}
@keyframes net-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
