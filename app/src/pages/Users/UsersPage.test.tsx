import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@contract';
import { realApi, setApi } from '../../api';
import { ApiClientError } from '../../api/client';
import { ToastProvider } from '../../ui';
import { UsersPage } from './UsersPage';

const sampleUsers: User[] = [
  {
    id: 'u1',
    username: 'plus',
    displayName: 'Alex',
    role: 'admin',
    disabled: false,
    totpEnabled: true,
    lastLoginAt: '2026-12-05T10:52:00Z',
    createdAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'u2',
    username: 'ops',
    displayName: '值班',
    role: 'operator',
    disabled: false,
    totpEnabled: true,
    lastLoginAt: '2026-12-01T01:14:00Z',
    createdAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'u3',
    username: 'guest',
    displayName: '访客',
    role: 'viewer',
    disabled: true,
    totpEnabled: false,
    lastLoginAt: null,
    createdAt: '2026-12-01T00:00:00Z',
  },
];

function renderPage() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <UsersPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  setApi(realApi);
});

describe('UsersPage', () => {
  it('展示用户列表、状态徽标、说明行，并处理加载出错与空列表', async () => {
    const listMock = vi
      .fn<() => Promise<User[]>>()
      .mockRejectedValueOnce(new ApiClientError(500, { error: 'internal', message: '服务暂不可用。' }))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(sampleUsers);

    setApi({
      ...realApi,
      listUsers: listMock,
    });

    renderPage();

    // 出错态与重试
    expect(await screen.findByText('服务暂不可用。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '再试一次' }));

    // 空列表态
    expect(await screen.findByText('还没有用户。')).toBeInTheDocument();

    // 重新触发一次成功数据加载
    listMock.mockResolvedValueOnce(sampleUsers);
    // 切换成新渲染以验证正常表格
    cleanup();
    renderPage();

    expect(await screen.findByText('访客')).toBeInTheDocument();
    expect(screen.getByText('操作员')).toBeInTheDocument();
    expect(screen.getByText('只读')).toBeInTheDocument();
    expect(screen.getAllByText('已开')).toHaveLength(2);
    expect(screen.getByText('没开')).toBeInTheDocument();
    expect(screen.getByText('还没登录过')).toBeInTheDocument();
    expect(screen.getByText('已停用')).toBeInTheDocument();
    expect(
      screen.getByText('管理员什么都能做；操作员能用设备：远程桌面、串口、电源；只读只能看状态和日志。'),
    ).toBeInTheDocument();
  });

  it('支持添加用户、映射字段校验与 duplicate 错误，并弹出且销毁一次性临时密码', async () => {
    let users = [...sampleUsers];
    const createUserMock = vi.fn(async (input: { username: string; displayName: string; role: User['role'] }) => {
      if (input.username === 'ab') {
        throw new ApiClientError(422, {
          error: 'validation',
          message: '表单里有字段没填好。',
          fields: { username: '用户名需要 3 到 32 位小写字母或数字。' },
        });
      }
      if (input.username === 'alex') {
        throw new ApiClientError(409, {
          error: 'duplicate',
          message: '这个用户名已经存在。',
        });
      }
      const created: User = {
        id: 'u4',
        username: input.username,
        displayName: input.displayName,
        role: input.role,
        disabled: false,
        totpEnabled: false,
        lastLoginAt: null,
        createdAt: '2026-12-05T12:00:00Z',
      };
      users = [...users, created];
      return { user: created, tempPassword: 'TempPass!987' };
    });

    setApi({
      ...realApi,
      listUsers: async () => users,
      createUser: createUserMock,
    });

    renderPage();
    await screen.findByText('访客');

    fireEvent.click(screen.getByRole('button', { name: '添加用户' }));
    const dialog = screen.getByRole('dialog', { name: '添加用户' });

    fireEvent.change(within(dialog).getByLabelText('用户名'), { target: { value: 'ab' } });
    fireEvent.change(within(dialog).getByLabelText('显示名'), { target: { value: '新同事' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));

    expect(
      await within(dialog).findByText('用户名需要 3 到 32 位小写字母或数字。'),
    ).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText('用户名'), { target: { value: 'alex' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));
    expect(await within(dialog).findByText('这个用户名已经存在。')).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText('用户名'), { target: { value: 'alice' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: /操作员/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));

    const pwdDialog = await screen.findByRole('dialog', { name: '临时密码' });
    expect(
      within(pwdDialog).getByText('只显示这一次。对方第一次登录要改掉它。'),
    ).toBeInTheDocument();
    expect(within(pwdDialog).getByText('TempPass!987')).toBeInTheDocument();

    // 临时密码弹窗打开时，添加弹窗应已关闭
    expect(screen.queryByRole('dialog', { name: '添加用户' })).not.toBeInTheDocument();

    // 点击关闭后临时密码立刻从页面消失
    fireEvent.click(within(pwdDialog).getByRole('button', { name: '我记好了' }));
    expect(screen.queryByRole('dialog', { name: '临时密码' })).not.toBeInTheDocument();
    expect(screen.queryByText('TempPass!987')).not.toBeInTheDocument();
    expect(await screen.findByText('新同事')).toBeInTheDocument();
  });

  it('行菜单支持改角色、停用/启用、重置密码、重置两步验证、删除及错误提示', async () => {
    let users = [...sampleUsers];
    const updateUserMock = vi.fn(
      async (id: string, input: { role?: User['role']; disabled?: boolean }) => {
        if (id === 'u1' && input.disabled === true) {
          throw new ApiClientError(409, {
            error: 'self_forbidden',
            message: '不能停用或更改自己的角色。',
          });
        }
        if (id === 'u1' && input.role && input.role !== 'admin') {
          throw new ApiClientError(409, {
            error: 'last_admin',
            message: '不能停用或降级最后一个管理员。',
          });
        }
        users = users.map((u) => (u.id === id ? { ...u, ...input } : u));
        return users.find((u) => u.id === id)!;
      },
    );
    const resetPasswordMock = vi.fn(async () => ({ tempPassword: 'ResetPwd#321' }));
    const resetTotpMock = vi.fn(async (id: string) => {
      users = users.map((u) => (u.id === id ? { ...u, totpEnabled: false } : u));
    });
    const deleteUserMock = vi.fn(async (id: string) => {
      if (id === 'u1') {
        throw new ApiClientError(409, {
          error: 'last_admin',
          message: '不能删掉最后一个管理员。',
        });
      }
      users = users.filter((u) => u.id !== id);
    });

    setApi({
      ...realApi,
      listUsers: async () => users,
      updateUser: updateUserMock,
      resetUserPassword: resetPasswordMock,
      resetUserTotp: resetTotpMock,
      deleteUser: deleteUserMock,
    });

    renderPage();
    await screen.findByText('访客');

    const moreButtons = screen.getAllByRole('button', { name: '更多操作' });
    // 第 1 行 alex：触发停用错误 Toast
    fireEvent.click(moreButtons[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: '停用' }));
    expect(await screen.findByText('不能停用或更改自己的角色。')).toBeInTheDocument();

    // 第 2 行 ops：改角色为只读
    fireEvent.click(screen.getAllByRole('button', { name: '更多操作' })[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: '改角色' }));
    const roleDialog = await screen.findByRole('dialog', { name: /改角色/ });
    expect(within(roleDialog).getByRole('radio', { name: /操作员/ })).toBeChecked();
    fireEvent.click(within(roleDialog).getByRole('radio', { name: /只读/ }));
    fireEvent.click(within(roleDialog).getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(updateUserMock).toHaveBeenCalledWith('u2', { role: 'viewer' });
    });

    // 第 2 行 ops：重置密码 -> 确认 -> 临时密码弹窗 -> 关闭清空
    fireEvent.click(screen.getAllByRole('button', { name: '更多操作' })[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: '重置密码' }));
    const confirmPwdDialog = await screen.findByRole('dialog', { name: '重置密码：ops' });
    fireEvent.click(within(confirmPwdDialog).getByRole('button', { name: '重置密码' }));

    const tempPwdDialog = await screen.findByRole('dialog', { name: '临时密码' });
    expect(within(tempPwdDialog).getByText('ResetPwd#321')).toBeInTheDocument();
    fireEvent.click(within(tempPwdDialog).getByRole('button', { name: '我记好了' }));
    expect(screen.queryByText('ResetPwd#321')).not.toBeInTheDocument();

    // 第 2 行 ops：重置两步验证 -> 确认 -> Toast
    fireEvent.click(screen.getAllByRole('button', { name: '更多操作' })[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: '重置两步验证' }));
    const confirmTotpDialog = await screen.findByRole('dialog', { name: '重置两步验证：ops' });
    fireEvent.click(within(confirmTotpDialog).getByRole('button', { name: '重置两步验证' }));
    expect(await screen.findByText('已重置两步验证。')).toBeInTheDocument();

    // 第 3 行 guest：删除用户需要输入完全一致的用户名
    fireEvent.click(screen.getAllByRole('button', { name: '更多操作' })[2]);
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    const delDialog = await screen.findByRole('dialog', { name: '删除用户：guest' });
    const delBtn = within(delDialog).getByRole('button', { name: '删除用户' });
    expect(delBtn).toBeDisabled();

    fireEvent.change(within(delDialog).getByLabelText('输入用户名'), {
      target: { value: 'gues' },
    });
    expect(delBtn).toBeDisabled();

    fireEvent.change(within(delDialog).getByLabelText('输入用户名'), {
      target: { value: 'guest' },
    });
    expect(delBtn).toBeEnabled();
    fireEvent.click(delBtn);

    await waitFor(() => {
      expect(deleteUserMock).toHaveBeenCalledWith('u3');
    });
    await waitFor(() => {
      expect(screen.queryByText('访客')).not.toBeInTheDocument();
    });
  });
});
