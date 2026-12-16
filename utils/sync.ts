/** 项目地址必须是可访问的 HTTP 或 HTTPS 页面。 */
export interface ProjectAddress {
  url: string;
}

/** 单个 localStorage 键的映射和自动触发开关。 */
export interface KeyBinding {
  id: string;
  bindingVersion: number;
  sourceKey: string;
  targetKey: string;
  autoCollect: boolean;
  autoWrite: boolean;
}

/** 规则中的值仅在缓存中保存，界面状态不包含源值。 */
export interface SyncRule {
  id: string;
  name: string;
  schemaVersion: 1;
  revision: number;
  enabled: boolean;
  source: ProjectAddress;
  target: ProjectAddress;
  conflictPolicy: 'fillMissing' | 'overwrite';
  bindings: KeyBinding[];
}

export interface CachedValue {
  bindingVersion: number;
  state: 'present' | 'missing';
  value?: string;
  collectedAt: number;
}

export type OperationCode =
  | 'collected'
  | 'written'
  | 'same'
  | 'preserved'
  | 'missing'
  | 'waiting'
  | 'collectFailed'
  | 'writeFailed'
  | 'permission'
  | 'pageMismatch'
  | 'paused'
  | 'cleared';

export interface BindingStatus {
  bindingId: string;
  code: OperationCode;
  message: string;
  updatedAt: number;
  trigger: 'manual' | 'automatic' | 'settings';
}

export interface ExtensionState {
  rules: SyncRule[];
  activeRuleId: string;
  cache: Record<string, CachedValue>;
  statuses: Record<string, BindingStatus>;
  lastOperation: number | null;
}

export type UserCommand =
  | { type: 'state:get' }
  | { type: 'state:save'; rule: SyncRule; configId?: string }
  | { type: 'state:select'; configId: string }
  | { type: 'state:create' }
  | { type: 'state:delete'; configId: string }
  | { type: 'state:import'; rules: SyncRule[] }
  | { type: 'state:clear-cache'; configId?: string }
  | { type: 'state:authorize'; configId?: string }
  | { type: 'operation:collect'; configId?: string }
  | { type: 'operation:write'; configId?: string }
  | { type: 'tab:current' };

export interface CommandResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

/** 新建一份默认规则，确保各处默认行为一致。 */
export function createDefaultRule(): SyncRule {
  return {
    id: crypto.randomUUID(),
    name: '新配置',
    schemaVersion: 1,
    revision: 0,
    enabled: true,
    source: { url: '' },
    target: { url: '' },
    conflictPolicy: 'fillMissing',
    bindings: [],
  };
}

/** 校验并规范化 HTTP(S) 项目地址。 */
export function parseProjectUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error('请输入有效的 HTTP 或 HTTPS 项目地址');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('项目地址仅支持不含账号信息的 HTTP 或 HTTPS 地址');
  }
  return parsed;
}

/** 按协议、主机和端口判断是否为同一个 localStorage 空间。 */
export function sameOrigin(left: string, right: string): boolean {
  return parseProjectUrl(left).origin === parseProjectUrl(right).origin;
}

/** 页面路径需命中配置路径自身或其子路径。 */
export function matchesProjectPage(pageUrl: string, projectUrl: string): boolean {
  const page = parseProjectUrl(pageUrl);
  const project = parseProjectUrl(projectUrl);
  if (page.origin !== project.origin) return false;
  const basePath = project.pathname.replace(/\/$/, '') || '/';
  return basePath === '/' || page.pathname === basePath || page.pathname.startsWith(`${basePath}/`);
}

/** 为浏览器权限 API 生成主机匹配模式，端口由后台再次严格检查。 */
export function hostPermissionPattern(value: string): string {
  const url = parseProjectUrl(value);
  return `${url.protocol}//${url.hostname}/*`;
}

/** 对规则执行可显示给用户的校验，避免错误映射进入后台。 */
export function validateRule(input: SyncRule): SyncRule {
  const rule: SyncRule = {
    ...input,
    source: { url: parseProjectUrl(input.source.url).href },
    target: { url: parseProjectUrl(input.target.url).href },
    bindings: input.bindings.map((binding) => ({ ...binding, sourceKey: binding.sourceKey.trim(), targetKey: binding.targetKey.trim() || binding.sourceKey.trim() })),
  };
  const ids = new Set<string>();
  const targets = new Set<string>();
  for (const binding of rule.bindings) {
    if (!binding.sourceKey) throw new Error('每个映射都需要填写源键');
    if (!binding.targetKey) throw new Error('目标键不能为空');
    if (ids.has(binding.id)) throw new Error('映射标识重复，请刷新页面后重试');
    if (targets.has(binding.targetKey)) throw new Error(`目标键「${binding.targetKey}」重复`);
    ids.add(binding.id);
    targets.add(binding.targetKey);
  }
  return rule;
}

/** 返回同源映射可能覆盖其他映射源键的提示。 */
export function getRuleWarnings(rule: SyncRule): string[] {
  if (!sameOrigin(rule.source.url, rule.target.url)) return [];
  return rule.bindings.flatMap((target) => {
    const affected = rule.bindings.find((item) => item.sourceKey === target.targetKey && item.id !== target.id);
    return affected ? [`目标键「${target.targetKey}」同时是另一项的源键「${affected.sourceKey}」，同步后下次采集可能读到新值。`] : [];
  });
}

/** 稳定地创建映射标识，避免依赖数组位置。 */
export function createBinding(): KeyBinding {
  return {
    id: crypto.randomUUID(),
    bindingVersion: 1,
    sourceKey: '',
    targetKey: '',
    autoCollect: false,
    autoWrite: false,
  };
}

/** 创建初始扩展状态。 */
export function createDefaultState(): ExtensionState {
  const rule = createDefaultRule();
  return { rules: [rule], activeRuleId: rule.id, cache: {}, statuses: {}, lastOperation: null };
}
