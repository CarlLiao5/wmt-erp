/**
 * Login failures carry different meanings, so they get different messages.
 * A wrong password is 401; a database or proxy hiccup is 5xx and must not be
 * reported as a wrong password, or a correct password looks rejected.
 */
export function loginErrorMessage(status: number, serverMessage?: string): string {
  const detail = (serverMessage ?? '').trim();
  if (status === 401) return '用户名、邮箱或密码错误，请重试';
  if (status === 403) return '该账号没有登录权限，请联系管理员';
  if (status === 429) return '尝试次数过多，请稍后再试';
  if (status >= 500) return detail ? `服务器暂时不可用（${detail}），请稍后重试` : '服务器暂时不可用，请稍后重试';
  return detail || '登录失败，请稍后重试';
}
