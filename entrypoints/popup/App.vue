<script lang="ts" setup>
import { computed, onMounted, ref } from "vue";
import { ElMessage } from "element-plus";
import { errorMessage, sendCommand } from "@/utils/client";
import { hostPermissionPattern, type ExtensionState } from "@/utils/sync";

interface PopupData {
  state: ExtensionState;
  permissions: { sourceGranted: boolean; targetGranted: boolean };
}

const data = ref<PopupData | null>(null);
const currentUrl = ref("");
const busy = ref(false);
const activeRule = computed(() =>
  data.value?.state.rules.find(
    (rule) => rule.id === data.value?.state.activeRuleId,
  ),
);
const activeLastOperation = computed(() => {
  const current = data.value;
  const selected = activeRule.value;
  if (!current || !selected) return undefined;
  return (
    Math.max(
      0,
      ...selected.bindings.map(
        (binding) => current.state.statuses[binding.id]?.updatedAt ?? 0,
      ),
    ) || undefined
  );
});
const totalCached = computed(() => {
  const current = data.value;
  return activeRule.value && current
    ? activeRule.value.bindings.filter(
        (binding) => current.state.cache[binding.id]?.state === "present",
      ).length
    : 0;
});

/** 从后台同步规则、缓存状态、授权状态和当前标签页地址。 */
async function refresh() {
  try {
    data.value = await sendCommand<PopupData>({ type: "state:get" });
    const tab = await sendCommand<{ url?: string } | null>({
      type: "tab:current",
    });
    currentUrl.value = tab?.url ?? "";
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

/** 让弹窗操作目标随当前选中的独立配置切换。 */
async function selectConfig(configId: string) {
  try {
    await sendCommand<ExtensionState>({ type: "state:select", configId });
    await refresh();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

/** 直接在扩展弹窗的用户点击回调中申请权限，满足浏览器手势要求。 */
async function requestPermissions() {
  if (!data.value) return;
  busy.value = true;
  try {
    const { source, target } = activeRule.value!;
    const origins = [source.url, target.url]
      .filter(Boolean)
      .map(hostPermissionPattern);
    if (!origins.length)
      throw new Error("请先在设置中填写源项目和目标项目地址");
    await browser.permissions.request({ origins: [...new Set(origins)] });
    await refresh();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    busy.value = false;
  }
}

/** 统一处理手动采集和同步操作，并刷新逐键结果。 */
async function operate(type: "operation:collect" | "operation:write") {
  busy.value = true;
  try {
    data.value = {
      ...data.value!,
      state: await sendCommand<ExtensionState>({
        type,
        configId: activeRule.value?.id,
      }),
    };
    ElMessage.success(
      type === "operation:collect"
        ? "采集流程已完成，请查看各项状态"
        : "同步操作已完成，请查看各项状态",
    );
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    busy.value = false;
    await refresh();
  }
}

/** 在弹窗中仅显示映射名称和状态，避免展示缓存值。 */
function statusText(id: string) {
  return data.value?.state.statuses[id]?.message ?? "等待操作";
}

function statusType(id: string): "success" | "warning" | "danger" | "info" {
  const code = data.value?.state.statuses[id]?.code;
  if (["written", "collected", "same"].includes(code ?? "")) return "success";
  if (["preserved", "waiting", "missing", "paused"].includes(code ?? ""))
    return "warning";
  if (
    ["writeFailed", "collectFailed", "permission", "pageMismatch"].includes(
      code ?? "",
    )
  )
    return "danger";
  return "info";
}

function formatTime(value?: number) {
  return value ? new Date(value).toLocaleString() : "尚未采集";
}

onMounted(refresh);
</script>

<template>
  <main class="popup-shell">
    <header v-if="data" class="popup-header">
      <div class="brand-mark">LS</div>
      <div>
        <p class="eyebrow">LOCAL STORAGE TOOLKIT</p>
        <h1>本地配置同步</h1>
      </div>
      <el-select
        v-if="data.state.rules.length > 1"
        :model-value="data.state.activeRuleId"
        class="popup-config-select"
        size="small"
        @change="selectConfig"
        ><el-option
          v-for="config in data.state.rules"
          :key="config.id"
          :label="config.name"
          :value="config.id"
      /></el-select>
      <el-button
        text
        class="settings-button"
        aria-label="打开设置"
        @click="browser.runtime.openOptionsPage()"
        >设置</el-button
      >
    </header>

    <template v-if="data">
      <section class="page-context">
        <span class="context-dot" />
        <span class="context-label">当前页面</span>
        <span class="context-url" :title="currentUrl">{{
          currentUrl || "无法识别当前页面"
        }}</span>
      </section>

      <section class="overview-grid">
        <div class="overview-card">
          <span>已配置映射</span>
          <strong>{{
            (activeRule?.bindings.length ?? 0).toString().padStart(2, "0")
          }}</strong>
        </div>
        <div class="overview-card">
          <span>可用缓存</span>
          <strong>{{ totalCached.toString().padStart(2, "0") }}</strong>
        </div>
        <div class="overview-card">
          <span>规则状态</span>
          <strong
            class="state-label"
            :class="{ paused: !activeRule?.enabled }"
            >{{ activeRule?.enabled ? "运行中" : "已暂停" }}</strong
          >
        </div>
      </section>

      <section
        class="permission-strip"
        :class="{
          granted:
            data.permissions.sourceGranted && data.permissions.targetGranted,
        }"
      >
        <div class="permission-copy">
          <strong>{{
            data.permissions.sourceGranted && data.permissions.targetGranted
              ? "站点权限已就绪"
              : "需要站点访问权限"
          }}</strong>
          <span>{{
            data.permissions.sourceGranted && data.permissions.targetGranted
              ? "仅访问设置中列出的项目地址"
              : "授权后才能读取或写入所选项目的 localStorage"
          }}</span>
        </div>
        <el-button
          v-if="
            !data.permissions.sourceGranted || !data.permissions.targetGranted
          "
          size="small"
          :loading="busy"
          @click="requestPermissions"
          >授权</el-button
        >
        <span v-else class="permission-check">✓</span>
      </section>

      <section class="actions-panel">
        <div class="section-heading">
          <div>
            <p class="eyebrow">MANUAL CONTROL</p>
            <h2>手动操作</h2>
          </div>
          <span class="hint-label">自动操作按映射单独设置</span>
        </div>
        <div class="action-buttons">
          <el-button
            class="collect-button"
            :loading="busy"
            :disabled="!activeRule?.bindings.length"
            @click="operate('operation:collect')"
          >
            <span class="button-symbol">↓</span
            ><span><b>采集源值</b><small>从源项目读取所选键</small></span>
          </el-button>
          <el-button
            class="write-button"
            :loading="busy"
            :disabled="!activeRule?.bindings.length"
            @click="operate('operation:write')"
          >
            <span class="button-symbol">↑</span
            ><span><b>同步到目标</b><small>按冲突策略写入目标</small></span>
          </el-button>
        </div>
      </section>

      <section class="mapping-section">
        <div class="section-heading compact-heading">
          <div>
            <p class="eyebrow">SYNC ACTIVITY</p>
            <h2>最近状态</h2>
          </div>
          <span class="hint-label">{{
            activeLastOperation
              ? formatTime(activeLastOperation)
              : "暂无操作记录"
          }}</span>
        </div>
        <div v-if="activeRule?.bindings.length" class="mapping-list">
          <article
            v-for="binding in activeRule.bindings"
            :key="binding.id"
            class="mapping-row"
          >
            <div class="mapping-info">
              <strong>{{ binding.sourceKey || "未命名映射" }}</strong>
              <span
                v-if="
                  binding.targetKey && binding.targetKey !== binding.sourceKey
                "
                >写入到 {{ binding.targetKey }}</span
              >
              <span v-else>源键与目标键相同</span>
              <small
                >采集时间
                {{
                  formatTime(data.state.cache[binding.id]?.collectedAt)
                }}</small
              >
            </div>
            <el-tag :type="statusType(binding.id)" effect="light" round>{{
              statusText(binding.id)
            }}</el-tag>
          </article>
        </div>
        <div v-else class="empty-state">
          <div class="empty-icon">＋</div>
          <strong>还没有同步映射</strong>
          <span>添加项目地址和 localStorage 键后即可开始</span>
          <el-button
            type="primary"
            text
            @click="browser.runtime.openOptionsPage()"
            >前往设置 <span>↗</span></el-button
          >
        </div>
      </section>
      <footer class="popup-footer">
        <span>源值仅保存在当前浏览器</span><span>BUILD 01 · MV3</span>
      </footer>
    </template>
    <div v-else class="loading-state"><span>正在载入扩展状态…</span></div>
  </main>
</template>
