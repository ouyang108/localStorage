<script lang="ts" setup>
import { computed, onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import type { UploadFile } from "element-plus";
import { errorMessage, sendCommand } from "@/utils/client";
import {
  createBinding,
  getRuleWarnings,
  hostPermissionPattern,
  validateRule,
  type ExtensionState,
  type SyncRule,
} from "@/utils/sync";

interface SettingsData {
  state: ExtensionState;
  permissions: { sourceGranted: boolean; targetGranted: boolean };
}

const state = ref<ExtensionState | null>(null);
const rule = ref<SyncRule | null>(null);
const permissions = reactive({ sourceGranted: false, targetGranted: false });
const loading = ref(true);
const saving = ref(false);
const selectedTab = ref("projects");
const enabledCount = computed(
  () =>
    rule.value?.bindings.filter(
      (binding) => binding.autoCollect || binding.autoWrite,
    ).length ?? 0,
);
const activeCacheCount = computed(() => {
  const current = state.value;
  return rule.value && current
    ? rule.value.bindings.filter(
        (binding) => current.cache[binding.id]?.state === "present",
      ).length
    : 0;
});
const activeLastOperation = computed(() => {
  if (!rule.value || !state.value) return undefined;
  return (
    Math.max(
      0,
      ...rule.value.bindings.map(
        (binding) => state.value!.statuses[binding.id]?.updatedAt ?? 0,
      ),
    ) || undefined
  );
});

/** 加载已保存规则，并把权限状态与配置分开管理。 */
async function refresh() {
  const data = await sendCommand<SettingsData>({ type: "state:get" });
  state.value = data.state;
  rule.value = structuredClone(
    data.state.rules.find((item) => item.id === data.state.activeRuleId)!,
  );
  permissions.sourceGranted = data.permissions.sourceGranted;
  permissions.targetGranted = data.permissions.targetGranted;
}

/** 切换当前编辑的配置，并让后台记住本次选择。 */
async function selectConfig(configId: string) {
  try {
    state.value = await sendCommand<ExtensionState>({
      type: "state:select",
      configId,
    });
    await refresh();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

/** 新建独立配置，配置项、缓存和操作状态互不影响。 */
async function createConfig() {
  try {
    state.value = await sendCommand<ExtensionState>({ type: "state:create" });
    await refresh();
    ElMessage.success("已创建新配置");
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

/** 删除当前配置前确认，并保留至少一个配置。 */
async function deleteConfig() {
  if (!rule.value || !state.value || state.value.rules.length < 2) return;
  try {
    await ElMessageBox.confirm(
      `删除「${rule.value.name}」会同时清除它的映射、缓存和状态。`,
      "删除配置",
      {
        type: "warning",
        confirmButtonText: "删除配置",
        cancelButtonText: "取消",
      },
    );
    state.value = await sendCommand<ExtensionState>({
      type: "state:delete",
      configId: rule.value.id,
    });
    await refresh();
    ElMessage.success("配置已删除");
  } catch (error) {
    if (error !== "cancel" && error !== "close")
      ElMessage.error(errorMessage(error));
  }
}

/** 将所选配置或全部配置导出为 JSON 文件，不携带采集缓存和值。 */
function exportConfigs(scope: "current" | "all") {
  if (!state.value || !rule.value) return;
  const rules =
    scope === "current"
      ? [rule.value]
      : state.value.rules.map((item) =>
          item.id === rule.value!.id ? rule.value! : item,
        );
  const payload = {
    format: "localstorage-sync-config",
    version: 1,
    exportedAt: new Date().toISOString(),
    // 从 Vue 响应式对象中逐字段提取普通数据，避免 structuredClone 无法克隆代理对象。
    rules: rules.map((item) => ({
      id: item.id,
      name: item.name,
      schemaVersion: item.schemaVersion,
      revision: item.revision,
      enabled: item.enabled,
      source: { url: item.source.url },
      target: { url: item.target.url },
      conflictPolicy: item.conflictPolicy,
      bindings: item.bindings.map((binding) => ({
        id: binding.id,
        bindingVersion: binding.bindingVersion,
        sourceKey: binding.sourceKey,
        targetKey: binding.targetKey,
        autoCollect: binding.autoCollect,
        autoWrite: binding.autoWrite,
      })),
    })),
  };
  const fileBlob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const downloadUrl = URL.createObjectURL(fileBlob);
  const link = document.createElement("a");
  link.href = downloadUrl;
  const safeConfigName = (rule.value.name || "同步配置").replace(
    /[\\/:*?"<>|]/g,
    "_",
  );
  link.download =
    scope === "current"
      ? `${safeConfigName}.json`
      : "本地配置同步-全部配置.json";
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  // 给浏览器留出启动下载的时间，再释放临时 Blob URL。
  window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
  ElMessage.success(
    scope === "current" ? "当前配置已导出" : `已导出 ${rules.length} 份配置`,
  );
}

/** 导入本工具导出的单配置或多配置文件，由后台重新生成标识并初始化缓存。 */
async function importConfigs(uploadFile: UploadFile) {
  const file = uploadFile.raw;
  if (!file) return;
  try {
    const parsed: unknown = JSON.parse(await file.text());
    const value = parsed as {
      format?: string;
      version?: number;
      rules?: unknown;
      rule?: unknown;
    };
    if (value.format !== "localstorage-sync-config" || value.version !== 1)
      throw new Error("文件格式不受支持，请选择本地配置同步导出的 JSON 文件");
    const rules = Array.isArray(value.rules)
      ? value.rules
      : value.rule
        ? [value.rule]
        : [];
    if (!rules.length) throw new Error("文件中没有配置内容");
    state.value = await sendCommand<ExtensionState>({
      type: "state:import",
      rules: rules as SyncRule[],
    });
    await refresh();
    ElMessage.success(`已导入 ${rules.length} 份配置`);
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

/** 申请单个配置项目对应的主机权限。 */
async function requestPermission(which: "source" | "target") {
  if (!rule.value) return;
  try {
    const value = rule.value[which].url;
    const granted = await browser.permissions.request({
      origins: [hostPermissionPattern(value)],
    });
    if (!granted) ElMessage.warning("尚未授予此项目的站点权限");
    if (which === "source") permissions.sourceGranted = granted;
    else permissions.targetGranted = granted;
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

/** 保存时执行地址和映射校验，对同源写回风险给出确认提示。 */
async function saveSettings(): Promise<boolean> {
  if (!rule.value) return false;
  saving.value = true;
  try {
    const normalized = validateRule(rule.value);
    const warnings = getRuleWarnings(normalized);
    if (warnings.length) {
      await ElMessageBox.confirm(warnings.join("\n"), "同源映射提醒", {
        confirmButtonText: "仍然保存",
        cancelButtonText: "返回修改",
        type: "warning",
      });
    }
    await sendCommand<ExtensionState>({
      type: "state:save",
      rule: normalized,
      configId: normalized.id,
    });
    await refresh();
    ElMessage.success("设置已保存，受影响映射的旧缓存已失效");
    return true;
  } catch (error) {
    if (error !== "cancel" && error !== "close")
      ElMessage.error(errorMessage(error));
    return false;
  } finally {
    saving.value = false;
  }
}

/** 新增映射默认关闭两种自动操作，避免保存配置后意外读写。 */
function addBinding() {
  rule.value?.bindings.push(createBinding());
}

/** 移除映射并在保存后清理其缓存和状态。 */
function removeBinding(index: number) {
  rule.value?.bindings.splice(index, 1);
}

/** 规则暂停后后台停止导航触发的采集和写入。 */
async function toggleRule(enabled: boolean) {
  if (!rule.value) return;
  rule.value.enabled = enabled;
  if (!(await saveSettings())) rule.value.enabled = !enabled;
}

/** 清除所有源值缓存，保留规则和最近操作状态。 */
async function clearCache() {
  try {
    await ElMessageBox.confirm(
      "清除后需要重新打开源项目采集值。此操作不会修改目标项目已有数据。",
      "清除源值缓存",
      {
        type: "warning",
        confirmButtonText: "清除缓存",
        cancelButtonText: "取消",
      },
    );
    state.value = await sendCommand<ExtensionState>({
      type: "state:clear-cache",
      configId: rule.value?.id,
    });
    ElMessage.success("源值缓存已清除");
  } catch (error) {
    if (error !== "cancel" && error !== "close")
      ElMessage.error(errorMessage(error));
  }
}

function formatTime(value?: number) {
  return value ? new Date(value).toLocaleString() : "尚无记录";
}

onMounted(async () => {
  try {
    await refresh();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <main class="settings-page">
    <header class="settings-topbar">
      <div class="settings-brand">
        <div class="brand-mark">LS</div>
        <span>LOCAL STORAGE TOOLKIT</span>
      </div>
      <div class="topbar-actions">
        <span class="local-only"><i /> 数据仅存储在本机</span>
        <el-button
          :loading="saving"
          type="primary"
          class="save-top"
          @click="saveSettings"
          >保存设置</el-button
        >
      </div>
    </header>

    <div class="settings-layout" v-loading="loading">
      <aside class="settings-sidebar">
        <p class="sidebar-caption">WORKSPACE</p>
        <el-menu
          :default-active="selectedTab"
          @select="(key) => (selectedTab = String(key))"
        >
          <el-menu-item
            v-for="item in [
              { id: 'projects', label: '项目与映射', icon: '⌘' },
              { id: 'behavior', label: '同步行为', icon: '◷' },
              { id: 'privacy', label: '数据与权限', icon: '◇' },
            ]"
            :key="item.id"
            :index="item.id"
          >
            <span>{{ item.icon }}</span><span>{{ item.label }}</span>
            <!-- <el-badge
              v-if="item.id === 'projects'"
              :value="rule?.bindings.length ?? 0"
            /> -->
          </el-menu-item>
        </el-menu>
        <div class="sidebar-rule-card">
          <div class="rule-card-title">
            <span class="status-pulse" :class="{ off: !rule?.enabled }" />{{
              rule?.enabled ? "同步规则运行中" : "同步规则已暂停"
            }}
          </div>
          <p>页面打开或刷新时，按每个映射的开关执行自动操作。</p>
          <div class="rule-card-bottom">
            <span>{{ enabledCount }} 项启用自动操作</span
            ><el-switch
              :model-value="rule?.enabled ?? false"
              size="small"
              @change="(value) => toggleRule(Boolean(value))"
            />
          </div>
        </div>
        <div class="sidebar-footer">
          <span>WXT · Vue 3</span><span>VERSION 1.0</span>
        </div>
      </aside>

      <section v-if="rule && state" class="settings-content">
        <template v-if="selectedTab === 'projects'">
          <div class="content-heading">
            <div>
              <p class="eyebrow">CONFIGURATION</p>
              <h1>项目与键映射</h1>
              <p class="page-description">
                为不同项目组合建立独立配置，分别管理映射、缓存和自动行为。
              </p>
            </div>
            <el-tag effect="plain" round
              >{{ state.rules.length }} 个配置</el-tag
            >
          </div>
          <section class="config-switcher">
            <div class="config-tabs">
              <el-select
                :model-value="rule.id"
                class="config-choice-select"
                @change="selectConfig(String($event))"
                ><el-option
                  v-for="config in state.rules"
                  :key="config.id"
                  :label="`${config.name || '未命名配置'}（${config.bindings.length}）`"
                  :value="config.id" /></el-select
              ><el-button @click="createConfig">新建配置</el-button
              ><el-button @click="exportConfigs('current')"
                >导出当前配置</el-button
              ><el-button @click="exportConfigs('all')">导出全部配置</el-button
              ><el-upload
                accept="application/json,.json"
                :auto-upload="false"
                :show-file-list="false"
                :on-change="importConfigs"
                ><el-button>导入 JSON</el-button></el-upload
              >
            </div>
            <div class="config-details">
              <label class="config-name-field"
                ><span>配置名称</span
                ><el-input
                  v-model="rule.name"
                  placeholder="例如 个人项目 → 测试环境"
              /></label>
              <div class="config-meta">
                <span>独立缓存与同步规则</span
                ><el-button
                  v-if="state.rules.length > 1"
                  link
                  type="danger"
                  @click="deleteConfig"
                  >删除此配置</el-button
                >
              </div>
            </div>
          </section>
          <div class="project-grid">
            <article class="project-card source-card">
              <div class="project-heading">
                <div class="project-icon source-icon">↓</div>
                <div>
                  <span class="eyebrow">SOURCE PROJECT</span>
                  <h2>源项目</h2>
                </div>
                <el-tag
                  size="small"
                  :type="permissions.sourceGranted ? 'success' : 'warning'"
                  effect="light"
                  >{{ permissions.sourceGranted ? "已授权" : "待授权" }}</el-tag
                >
              </div>
              <el-input
                v-model="rule.source.url"
                placeholder="https://app.example.com"
                class="url-input"
                ><template #prefix
                  ><span class="url-prefix">↗</span></template
                ></el-input
              >
              <div class="project-footnote">
                <span>HTTP 或 HTTPS 地址，可包含本地开发端口</span
                ><el-button
                  v-if="!permissions.sourceGranted"
                  link
                  type="primary"
                  @click="requestPermission('source')"
                  >申请权限</el-button
                >
              </div>
            </article>
            <article class="project-card target-card">
              <div class="project-heading">
                <div class="project-icon target-icon">↑</div>
                <div>
                  <span class="eyebrow">TARGET PROJECT</span>
                  <h2>目标项目</h2>
                </div>
                <el-tag
                  size="small"
                  :type="permissions.targetGranted ? 'success' : 'warning'"
                  effect="light"
                  >{{ permissions.targetGranted ? "已授权" : "待授权" }}</el-tag
                >
              </div>
              <el-input
                v-model="rule.target.url"
                placeholder="https://admin.example.com"
                class="url-input"
                ><template #prefix
                  ><span class="url-prefix">↗</span></template
                ></el-input
              >
              <div class="project-footnote">
                <span>仅写入下方映射的键，不影响其他数据</span
                ><el-button
                  v-if="!permissions.targetGranted"
                  link
                  type="primary"
                  @click="requestPermission('target')"
                  >申请权限</el-button
                >
              </div>
            </article>
          </div>

          <div class="mapping-heading">
            <div>
              <div class="heading-with-count">
                <h2>同步键映射</h2>
                <span class="count-pill">{{ rule.bindings.length }}</span>
              </div>
              <p>未填写目标键时会沿用源键名。</p>
            </div>
            <el-button class="add-binding" @click="addBinding"
              ><span>＋</span> 添加映射</el-button
            >
          </div>
          <div v-if="rule.bindings.length" class="bindings-list">
            <article
              v-for="(binding, index) in rule.bindings"
              :key="binding.id"
              class="binding-card"
            >
              <div class="binding-card-top">
                <div class="binding-index">
                  {{ String(index + 1).padStart(2, "0") }}
                </div>
                <div class="binding-title">
                  <strong>{{ binding.sourceKey || "新同步项" }}</strong><span
                    >映射配置</span
                  >
                </div>
                <el-button
                  text
                  class="delete-button"
                  aria-label="删除映射"
                  @click="removeBinding(index)"
                  >删除</el-button
                >
              </div>
              <div class="binding-fields">
                <label class="field-block"
                  ><span>源键名</span
                  ><el-input
                    v-model="binding.sourceKey"
                    placeholder="例如 theme 或 app.settings"
                /></label>
                <div class="mapping-arrow">→</div>
                <label class="field-block"
                  ><span>目标键名 <small>选填</small></span
                  ><el-input
                    v-model="binding.targetKey"
                    placeholder="留空时使用源键名"
                /></label>
              </div>
              <div class="binding-options">
                <div class="option-label">
                  <strong>自动采集</strong
                  ><span>打开或刷新源项目时保存此键</span>
                </div>
                <el-switch v-model="binding.autoCollect" />
                <div class="option-divider" />
                <div class="option-label">
                  <strong>自动写入</strong
                  ><span>打开或刷新目标项目时写入此键</span>
                </div>
                <el-switch v-model="binding.autoWrite" />
              </div>
              <div class="binding-status">
                <span
                  class="status-led"
                  :class="{
                    error: [
                      'writeFailed',
                      'collectFailed',
                      'permission',
                      'pageMismatch',
                    ].includes(state.statuses[binding.id]?.code ?? ''),
                  }"
                />{{ state.statuses[binding.id]?.message ?? "等待首次操作"
                }}<span class="status-time">{{
                  formatTime(state.statuses[binding.id]?.updatedAt)
                }}</span>
              </div>
            </article>
          </div>
          <div v-else class="empty-bindings">
            <el-empty description="还没有同步键映射"
              ><el-button type="primary" @click="addBinding"
                >添加第一个同步键</el-button
              ></el-empty
            >
          </div>
          <div class="bottom-actions">
            <div>
              <strong>{{ rule.bindings.length }} 个映射项</strong
              ><span class="default-text">自动采集和自动写入默认关闭</span>
            </div>
            <el-button :loading="saving" type="primary" @click="saveSettings"
              >保存所有更改</el-button
            >
          </div>
        </template>

        <template v-else-if="selectedTab === 'behavior'">
          <div class="content-heading">
            <div>
              <p class="eyebrow">SYNC BEHAVIOR</p>
              <h1>同步行为</h1>
              <p class="page-description">
                选择目标键已有内容时的处理方式，并查看自动操作的触发时机。
              </p>
            </div>
          </div>
          <section class="settings-panel">
            <div class="panel-heading">
              <div>
                <h2>目标键冲突策略</h2>
                <p>目标值为空字符串时仍视为已有值。</p>
              </div>
              <span class="panel-icon">⇄</span>
            </div>
            <el-radio-group v-model="rule.conflictPolicy" class="policy-options"
              ><el-radio value="fillMissing" border size="large"
                ><span class="radio-copy"
                  ><strong>仅填补缺失的键</strong
                  ><small>目标键已存在时保留原值</small></span
                ></el-radio
              ><el-radio value="overwrite" border size="large"
                ><span class="radio-copy"
                  ><strong>覆盖已有值</strong
                  ><small>目标值与源值不一致时写入源值</small></span
                ></el-radio
              ></el-radio-group
            >
          </section>
          <section class="settings-panel">
            <div class="panel-heading">
              <div>
                <h2>自动操作触发</h2>
                <p>页面主框架加载完成时，根据每项开关单独执行。</p>
              </div>
              <span class="panel-icon">◷</span>
            </div>
            <div class="trigger-row">
              <div>
                <strong>源项目打开或刷新</strong
                ><span>只处理开启自动采集的映射</span>
              </div>
              <el-tag effect="plain">自动采集</el-tag>
            </div>
            <div class="trigger-row">
              <div>
                <strong>目标项目打开或刷新</strong
                ><span>只处理开启自动写入且已有缓存的映射</span>
              </div>
              <el-tag effect="plain">自动写入</el-tag>
            </div>
            <div class="info-callout">
              页面运行期间修改的配置不会自动推送。可以在扩展弹窗中手动重新采集或同步。
            </div>
          </section>
          <div class="bottom-actions">
            <div>
              <strong>规则修订 {{ rule.revision }}</strong
              ><span class="default-text">修改后保存即生效</span>
            </div>
            <el-button :loading="saving" type="primary" @click="saveSettings"
              >保存所有更改</el-button
            >
          </div>
        </template>

        <template v-else>
          <div class="content-heading">
            <div>
              <p class="eyebrow">PRIVACY & ACCESS</p>
              <h1>数据与权限</h1>
              <p class="page-description">
                查看浏览器站点授权和本地缓存，并管理已采集的源值。
              </p>
            </div>
          </div>
          <section class="settings-panel privacy-panel">
            <div class="panel-heading">
              <div>
                <h2>站点访问权限</h2>
                <p>
                  扩展仅访问已配置项目所在的主机，并在操作时检查完整协议、主机、端口和路径。
                </p>
              </div>
              <span class="panel-icon">◇</span>
            </div>
            <div class="permission-row">
              <div>
                <strong>源项目</strong
                ><span>{{ rule.source.url || "尚未配置地址" }}</span>
              </div>
              <el-tag
                :type="permissions.sourceGranted ? 'success' : 'warning'"
                >{{
                  permissions.sourceGranted ? "已授权" : "未授权"
                }}</el-tag><el-button
                v-if="!permissions.sourceGranted"
                link
                type="primary"
                @click="requestPermission('source')"
                >申请权限</el-button
              >
            </div>
            <div class="permission-row">
              <div>
                <strong>目标项目</strong
                ><span>{{ rule.target.url || "尚未配置地址" }}</span>
              </div>
              <el-tag
                :type="permissions.targetGranted ? 'success' : 'warning'"
                >{{
                  permissions.targetGranted ? "已授权" : "未授权"
                }}</el-tag><el-button
                v-if="!permissions.targetGranted"
                link
                type="primary"
                @click="requestPermission('target')"
                >申请权限</el-button
              >
            </div>
          </section>
          <section class="settings-panel cache-panel">
            <div class="panel-heading">
              <div>
                <h2>源值缓存</h2>
                <p>缓存保存在当前浏览器配置中。界面只显示状态和采集时间。</p>
              </div>
              <span class="panel-icon">▤</span>
            </div>
            <div class="cache-summary">
              <div>
                <strong>{{ activeCacheCount }}</strong><span>有效源值</span>
              </div>
              <div class="cache-divider" />
              <div>
                <strong>{{ rule.bindings.length }}</strong><span>映射项目</span>
              </div>
              <div class="cache-last">
                最近活动<br /><b>{{ formatTime(activeLastOperation) }}</b>
              </div>
            </div>
            <el-button type="danger" plain @click="clearCache"
              >清除此配置的源值缓存</el-button
            >
          </section>
          <div class="privacy-note">
            <span>盾</span>
            <div>
              <strong>数据留在本机</strong>
              <p>
                源值、规则和操作状态保存在浏览器扩展存储中，不会发送到外部服务。状态记录不包含
                localStorage 值。
              </p>
            </div>
          </div>
          <div class="bottom-actions">
            <div>
              <strong>当前规则修订 {{ rule.revision }}</strong
              ><span class="default-text"
                >站点权限可以在浏览器扩展管理页面撤销</span
              >
            </div>
            <el-button :loading="saving" type="primary" @click="saveSettings"
              >保存所有更改</el-button
            >
          </div>
        </template>
      </section>
    </div>
  </main>
</template>
