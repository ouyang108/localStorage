import { defineBackground } from 'wxt/utils/define-background';
import { createDefaultState, hostPermissionPattern, matchesProjectPage, validateRule, type BindingStatus, type CachedValue, type ExtensionState, type KeyBinding, type SyncRule, type UserCommand } from '@/utils/sync';

const STORAGE_KEY = 'localStorageSyncState';
type BrowserTab = Browser.tabs.Tab & { documentId?: string };
let operationQueue: Promise<unknown> = Promise.resolve();
let initialStatePromise: Promise<ExtensionState> | null = null;

/** 所有状态变更串行执行，避免规则编辑与读写操作互相覆盖。 */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const result = operationQueue.then(task, task);
  operationQueue = result.catch(() => undefined);
  return result;
}

/** 从扩展私有存储加载状态，并兼容首次安装和不完整数据。 */
async function loadState(): Promise<ExtensionState> {
  const stored = await browser.storage.local.get(STORAGE_KEY);
  const storedState = stored[STORAGE_KEY] as (Partial<ExtensionState> & { rule?: SyncRule }) | undefined;
  if (storedState) initialStatePromise = null;
  if (storedState?.rules?.length && storedState.cache && storedState.statuses) {
    // 修复早期多配置数据中缺失或重复的 ID，保证界面保存的 ID 始终能被后台定位。
    const usedRuleIds = new Set<string>();
    let rulesChanged = false;
    const rules = storedState.rules.map((rule, index) => {
      let id = rule.id;
      if (!id || usedRuleIds.has(id)) {
        id = crypto.randomUUID();
        rulesChanged = true;
      }
      usedRuleIds.add(id);
      const name = rule.name?.trim() || `配置 ${index + 1}`;
      if (name !== rule.name) rulesChanged = true;
      return { ...rule, id, name };
    });
    const activeRuleId = rules.some((rule) => rule.id === storedState.activeRuleId)
      ? storedState.activeRuleId! : rules[0]!.id;
    const normalizedState = { ...storedState, rules, activeRuleId } as ExtensionState;
    if (rulesChanged || activeRuleId !== storedState.activeRuleId) await saveState(normalizedState);
    return normalizedState;
  }
  // 将旧版单配置状态迁移到多配置数据结构，并保留原缓存与状态。
  if (storedState?.rule && storedState.cache && storedState.statuses) {
    const migratedRule = { ...storedState.rule, id: storedState.rule.id || crypto.randomUUID(), name: storedState.rule.name || '默认配置' };
    const migrated = { rules: [migratedRule], activeRuleId: migratedRule.id, cache: storedState.cache, statuses: storedState.statuses, lastOperation: storedState.lastOperation ?? null };
    await browser.storage.local.set({ [STORAGE_KEY]: migrated });
    return migrated;
  }
  // 首次读取时立即持久化默认配置，保证随后的保存请求仍能找到同一个配置 ID。
  if (!initialStatePromise) {
    initialStatePromise = (async () => {
      const initialState = createDefaultState();
      await saveState(initialState);
      return initialState;
    })();
  }
  try {
    return await initialStatePromise;
  } catch (error) {
    initialStatePromise = null;
    throw error;
  }
}

/** 将最新状态一次性提交到本地扩展存储。 */
async function saveState(state: ExtensionState): Promise<void> {
  await browser.storage.local.set({ [STORAGE_KEY]: state });
}

/** 用户界面仅获取权限状态，不读取 localStorage 的具体内容。 */
async function getPermissionState(rule: SyncRule) {
  /** 空地址表示尚未完成配置，不参与权限查询。 */
  const hasPermission = async (value: string) => {
    if (!value.trim()) return false;
    try {
      return await browser.permissions.contains({ origins: [hostPermissionPattern(value)] });
    } catch {
      return false;
    }
  };
  const [sourceGranted, targetGranted] = await Promise.all([
    hasPermission(rule.source.url),
    hasPermission(rule.target.url),
  ]);
  return { sourceGranted, targetGranted };
}

/** 执行在目标页面隔离世界中的读取函数，只把所需键和值作为本次参数传入。 */
function readLocalStorage(keys: string[]) {
  return keys.map((key) => {
    try {
      const value = window.localStorage.getItem(key);
      return { key, ok: true, value, code: value === null ? 'missing' : 'present' };
    } catch (error) {
      return { key, ok: false, value: null, code: 'collectFailed', message: error instanceof Error ? error.message : String(error) };
    }
  });
}

/** 执行目标值比较与写入，单个键失败时继续处理其他映射。 */
function writeLocalStorage(items: Array<{ targetKey: string; cache: CachedValue; policy: SyncRule['conflictPolicy'] }>) {
  return items.map((item) => {
    try {
      const current = window.localStorage.getItem(item.targetKey);
      if (current === item.cache.value) return { key: item.targetKey, code: 'same' };
      if (current !== null && item.policy === 'fillMissing') return { key: item.targetKey, code: 'preserved' };
      window.localStorage.setItem(item.targetKey, item.cache.value ?? '');
      return { key: item.targetKey, code: 'written' };
    } catch (error) {
      return { key: item.targetKey, code: 'writeFailed', message: error instanceof Error ? error.message : String(error) };
    }
  });
}

const STATUS_MESSAGES: Record<string, string> = {
  collected: '已采集源值', written: '已写入目标', same: '源值与目标值一致', preserved: '目标已有值，已保留', missing: '源键不存在，未写入目标',
  waiting: '尚无有效缓存，请先采集源值', collectFailed: '读取源键失败', writeFailed: '写入目标键失败',
  permission: '缺少站点权限，请在设置中授权', pageMismatch: '当前页面与配置项目不匹配', paused: '规则已暂停', cleared: '源值缓存已清除',
};

/** 写入按映射保存的状态，不包含源值和目标值。 */
function setStatus(state: ExtensionState, binding: KeyBinding, code: string, trigger: BindingStatus['trigger'], detail?: string) {
  state.statuses[binding.id] = {
    bindingId: binding.id,
    code: code as BindingStatus['code'],
    message: detail ? `${STATUS_MESSAGES[code] ?? code}：${detail}` : (STATUS_MESSAGES[code] ?? code),
    updatedAt: Date.now(),
    trigger,
  };
}

/** 从活动标签页采集或写入规则指定的键，兼容同源项目和多端口。 */
async function runOperation(kind: 'collect' | 'write', trigger: BindingStatus['trigger'], configId: string, onlyIds?: string[], targetTab?: BrowserTab) {
  const state = await loadState();
  const rule = state.rules.find((item) => item.id === configId);
  if (!rule) throw new Error('所选配置已不存在，请重新选择');
  const tab = targetTab ?? ((await browser.tabs.query({ active: true, currentWindow: true }))[0] as BrowserTab | undefined);
  if (!tab?.id || !tab.url) throw new Error('请先打开源项目或目标项目页面');

  const projectUrl = kind === 'collect' ? rule.source.url : rule.target.url;
  const relevant = rule.bindings.filter((binding) => !onlyIds || onlyIds.includes(binding.id));
  const pageMatches = matchesProjectPage(tab.url, projectUrl);
  const granted = projectUrl.trim() ? await browser.permissions.contains({ origins: [hostPermissionPattern(projectUrl)] }).catch(() => false) : false;
  if (!granted) {
    for (const binding of relevant) setStatus(state, binding, 'permission', trigger);
    await saveState(state);
    return state;
  }
  if (!pageMatches) {
    for (const binding of relevant) setStatus(state, binding, 'pageMismatch', trigger);
    await saveState(state);
    throw new Error(kind === 'collect' ? '请在源项目页面点击采集' : '请在目标项目页面点击同步');
  }

  if (kind === 'collect') {
    const uniqueKeys = [...new Set(relevant.map((binding) => binding.sourceKey))];
    let readings: ReturnType<typeof readLocalStorage> = [];
    try {
      const [execution] = await browser.scripting.executeScript({ target: { tabId: tab.id, ...(tab.documentId ? { documentIds: [tab.documentId] } : {}) }, func: readLocalStorage, args: [uniqueKeys] });
      readings = execution?.result ?? [];
    } catch (error) {
      for (const binding of relevant) setStatus(state, binding, 'collectFailed', trigger, error instanceof Error ? error.message : String(error));
      state.lastOperation = Date.now();
      await saveState(state);
      return state;
    }
    const readingByKey = new Map(readings.map((item) => [item.key, item]));
    for (const binding of relevant) {
      const reading = readingByKey.get(binding.sourceKey);
      if (!reading?.ok) {
        setStatus(state, binding, 'collectFailed', trigger, reading?.message);
      } else {
        const cache: CachedValue = { bindingVersion: binding.bindingVersion, state: reading.value === null ? 'missing' : 'present', collectedAt: Date.now() };
        if (reading.value !== null) cache.value = reading.value;
        state.cache[binding.id] = cache;
        setStatus(state, binding, reading.value === null ? 'missing' : 'collected', trigger);
      }
    }
  } else {
    const candidates: Array<{ targetKey: string; cache: CachedValue; policy: SyncRule['conflictPolicy']; binding: KeyBinding }> = [];
    for (const binding of relevant) {
      const cache = state.cache[binding.id];
      if (!cache || cache.bindingVersion !== binding.bindingVersion) setStatus(state, binding, 'waiting', trigger);
      else if (cache.state === 'missing') setStatus(state, binding, 'missing', trigger);
      else candidates.push({ binding, targetKey: binding.targetKey, cache, policy: rule.conflictPolicy });
    }
    if (candidates.length) {
      const items = candidates.map(({ binding, targetKey, cache, policy }) => ({ bindingId: binding.id, targetKey, cache, policy }));
      let writeResults: ReturnType<typeof writeLocalStorage> = [];
      try {
        const [execution] = await browser.scripting.executeScript({
          target: { tabId: tab.id, ...(tab.documentId ? { documentIds: [tab.documentId] } : {}) }, func: writeLocalStorage,
          args: [items.map(({ targetKey, cache, policy }) => ({ targetKey, cache, policy }))],
        });
        writeResults = execution?.result ?? [];
      } catch (error) {
        for (const item of candidates) setStatus(state, item.binding, 'writeFailed', trigger, error instanceof Error ? error.message : String(error));
        state.lastOperation = Date.now();
        await saveState(state);
        return state;
      }
      const results = new Map(writeResults.map((item) => [item.key, item]));
      for (const item of candidates) {
        const result = results.get(item.targetKey);
        setStatus(state, item.binding, result?.code ?? 'writeFailed', trigger, result?.message);
      }
    }
  }
  state.lastOperation = Date.now();
  await saveState(state);
  return state;
}

/** 保存规则时使受影响映射的旧缓存失效。 */
async function saveRule(nextRule: SyncRule, configId: string): Promise<ExtensionState> {
  const state = await loadState();
  const previous = state.rules.find((item) => item.id === configId);
  if (!previous) throw new Error('此配置已不存在，请刷新后重试');
  const sourceChanged = previous.source.url !== nextRule.source.url;
  const targetChanged = previous.target.url !== nextRule.target.url;
  const bindings = nextRule.bindings.map((binding) => {
    const old = previous.bindings.find((entry) => entry.id === binding.id);
    const mappingChanged = !old || old.sourceKey !== binding.sourceKey || old.targetKey !== binding.targetKey || sourceChanged || targetChanged;
    return { ...binding, bindingVersion: old ? old.bindingVersion + (mappingChanged ? 1 : 0) : Math.max(1, binding.bindingVersion) };
  });
  const oldIds = new Set(previous.bindings.map((binding) => binding.id));
  const validIds = new Set(bindings.map((binding) => binding.id));
  for (const binding of bindings) {
    const old = previous.bindings.find((entry) => entry.id === binding.id);
    if (!old || old.bindingVersion !== binding.bindingVersion) {
      delete state.cache[binding.id];
      delete state.statuses[binding.id];
    }
  }
  for (const id of oldIds) if (!validIds.has(id)) { delete state.cache[id]; delete state.statuses[id]; }
  state.rules = state.rules.map((item) => item.id === configId ? { ...nextRule, id: configId, revision: previous.revision + 1, bindings } : item);
  await saveState(state);
  return state;
}

/** 后台命令入口，所有状态修改通过串行队列完成。 */
async function handleCommand(command: UserCommand) {
  switch (command.type) {
    case 'state:get': {
      const state = await loadState();
      const activeRule = state.rules.find((rule) => rule.id === state.activeRuleId)!;
      return { state, permissions: await getPermissionState(activeRule) };
    }
    case 'state:save': return enqueue(() => saveRule(validateRule(command.rule), command.configId ?? command.rule.id));
    case 'state:select': return enqueue(async () => {
      const state = await loadState();
      if (!state.rules.some((rule) => rule.id === command.configId)) throw new Error('找不到此配置');
      state.activeRuleId = command.configId;
      await saveState(state);
      return state;
    });
    case 'state:create': return enqueue(async () => {
      const state = await loadState();
      const rule = createDefaultState().rules[0]!;
      rule.name = `配置 ${state.rules.length + 1}`;
      state.rules.push(rule);
      state.activeRuleId = rule.id;
      await saveState(state);
      return state;
    });
    case 'state:delete': return enqueue(async () => {
      const state = await loadState();
      if (state.rules.length === 1) throw new Error('至少保留一个配置');
      const removed = state.rules.find((rule) => rule.id === command.configId);
      if (!removed) throw new Error('找不到此配置');
      const removedBindingIds = new Set(removed.bindings.map((binding) => binding.id));
      state.rules = state.rules.filter((rule) => rule.id !== command.configId);
      for (const id of removedBindingIds) { delete state.cache[id]; delete state.statuses[id]; }
      if (state.activeRuleId === command.configId) state.activeRuleId = state.rules[0]!.id;
      await saveState(state);
      return state;
    });
    case 'state:import': return enqueue(async () => {
      if (!command.rules.length) throw new Error('导入文件中没有可用配置');
      if (command.rules.length > 100) throw new Error('一次最多导入 100 份配置');
      const state = await loadState();
      const imported = command.rules.map((input, index) => {
        const checked = validateRule(input);
        return {
          ...checked,
          id: crypto.randomUUID(),
          name: checked.name.trim() || `导入配置 ${index + 1}`,
          revision: 0,
          bindings: checked.bindings.map((binding) => ({ ...binding, id: crypto.randomUUID(), bindingVersion: 1 })),
        };
      });
      state.rules.push(...imported);
      state.activeRuleId = imported[0]!.id;
      await saveState(state);
      return state;
    });
    case 'state:clear-cache': return enqueue(async () => {
      const state = await loadState();
      const rule = state.rules.find((item) => item.id === (command.configId ?? state.activeRuleId))!;
      for (const binding of rule.bindings) { delete state.cache[binding.id]; setStatus(state, binding, 'cleared', 'settings'); }
      await saveState(state);
      return state;
    });
    case 'operation:collect': return enqueue(() => runOperation('collect', 'manual', command.configId ?? ''));
    case 'operation:write': return enqueue(() => runOperation('write', 'manual', command.configId ?? ''));
    case 'tab:current': return (await browser.tabs.query({ active: true, currentWindow: true }))[0] ?? null;
    case 'state:authorize': {
      const state = await loadState();
      return getPermissionState(state.rules.find((rule) => rule.id === (command.configId ?? state.activeRuleId))!);
    }
  }
}

export default defineBackground(() => {
  // 限制扩展本地存储只允许受信任的扩展页面和后台访问。
  void browser.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => undefined);
  browser.runtime.onMessage.addListener((message: UserCommand, _sender, sendResponse) => {
    void handleCommand(message).then((data) => sendResponse({ ok: true, data })).catch((error: unknown) => {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
    });
    return true;
  });

  browser.webNavigation.onDOMContentLoaded.addListener((details) => {
    if (details.frameId !== 0) return;
    void enqueue(async () => {
      const state = await loadState();
      const matchedRules = state.rules.map((rule) => ({
        rule,
        collectIds: rule.enabled && matchesPage(details.url, rule.source.url) ? rule.bindings.filter((binding) => binding.autoCollect).map((binding) => binding.id) : [],
        writeIds: rule.enabled && matchesPage(details.url, rule.target.url) ? rule.bindings.filter((binding) => binding.autoWrite).map((binding) => binding.id) : [],
      })).filter((item) => item.collectIds.length || item.writeIds.length);
      if (!matchedRules.length) return;
      const activeTab = await browser.tabs.get(details.tabId);
      if (!activeTab) return;
      // 自动流程复用手动流程，执行前仍会逐次检查权限、来源和当前标签页。
      for (const item of matchedRules) {
        const operation = (kind: 'collect' | 'write', ids: string[]) => runOperation(kind, 'automatic', item.rule.id, ids, { ...activeTab, documentId: details.documentId });
        if (item.collectIds.length) await operation('collect', item.collectIds);
        if (item.writeIds.length) await operation('write', item.writeIds);
      }
    }).catch(() => undefined);
  });
});

/** 未填写或格式错误的项目地址不应阻断其他配置的自动操作。 */
function matchesPage(pageUrl: string, projectUrl: string): boolean {
  if (!projectUrl.trim()) return false;
  try { return matchesProjectPage(pageUrl, projectUrl); } catch { return false; }
}
