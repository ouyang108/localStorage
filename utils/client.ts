import type { CommandResponse, UserCommand } from '@/utils/sync';

/** 通过扩展运行时消息调用 Service Worker，并统一转换后台错误。 */
export async function sendCommand<T = unknown>(command: UserCommand): Promise<T> {
  const response = await browser.runtime.sendMessage(command) as CommandResponse<T>;
  if (!response?.ok) throw new Error(response?.error || '扩展后台暂时无法处理此操作');
  return response.data as T;
}

/** 将按钮操作中的异常转换为适合展示的中文提示。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
