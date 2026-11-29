import { expect, it } from 'vitest';
import { loginErrorMessage } from './loginMessage.js';

it('reports a wrong password only for an actual 401', () => {
  expect(loginErrorMessage(401)).toContain('密码错误');
});

it('does not blame the password when the server or proxy failed', () => {
  expect(loginErrorMessage(500)).not.toContain('密码错误');
  expect(loginErrorMessage(502)).not.toContain('密码错误');
  expect(loginErrorMessage(503)).not.toContain('密码错误');
  expect(loginErrorMessage(504)).not.toContain('密码错误');
  expect(loginErrorMessage(500)).toContain('服务器暂时不可用');
});

it('shows the server message for server errors when one is given', () => {
  expect(loginErrorMessage(500, '数据库保存失败')).toContain('数据库保存失败');
  expect(loginErrorMessage(500, '数据库保存失败')).toContain('服务器暂时不可用');
  expect(loginErrorMessage(500, '   ')).toBe('服务器暂时不可用，请稍后重试');
});

it('answers the remaining statuses distinctly', () => {
  expect(loginErrorMessage(403)).toContain('没有登录权限');
  expect(loginErrorMessage(429)).toContain('尝试次数过多');
  expect(loginErrorMessage(400, '缺少密码')).toBe('缺少密码');
  expect(loginErrorMessage(418, '')).toBe('登录失败，请稍后重试');
});
