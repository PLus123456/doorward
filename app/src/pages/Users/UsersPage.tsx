import { useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { User } from '@contract';
import { getApi } from '../../api';
import { isApiError, isReauthCancelledError } from '../../api/client';
import { formatFullTime, formatTime } from '../../lib/format';
import { roleLabel } from '../../lib/words';
import {
  Button,
  EmptyState,
  ErrorState,
  Menu,
  PageHead,
  Panel,
  Skeleton,
  StatusBadge,
  Table,
  useToast,
} from '../../ui';
import type { TableColumn } from '../../ui';
import { ChangeRoleDialog } from './ChangeRoleDialog';
import { CreateUserDialog } from './CreateUserDialog';
import { DeleteUserDialog } from './DeleteUserDialog';
import { TempPasswordDialog } from './TempPasswordDialog';
import { UserConfirmDialog } from './UserConfirmDialog';
import type { ConfirmUserAction } from './UserConfirmDialog';
import styles from './UsersPage.module.css';

function resolveErrorMessage(error: unknown): string {
  if (isApiError(error)) {
    return error.message;
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return '无法获取用户列表，请稍后重试';
}

/** 用户管理页面（仅管理员可见） */
export function UsersPage() {
  const queryClient = useQueryClient();
  const toast = useToast();

  const [createOpen, setCreateOpen] = useState(false);
  const [roleTarget, setRoleTarget] = useState<User | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmUserAction | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<User | null>(null);
  const [tempPassword, setTempPassword] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: () => getApi().listUsers(),
  });

  async function handleToggleDisabled(user: User) {
    if (togglingId) return;
    const nextDisabled = !user.disabled;
    setTogglingId(user.id);

    try {
      await getApi().updateUser(user.id, { disabled: nextDisabled });
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      toast.show({
        message: nextDisabled ? '已停用' : '已启用',
        tone: 'success',
      });
    } catch (err) {
      if (isReauthCancelledError(err)) return;
      const message = isApiError(err)
        ? err.message
        : err instanceof Error && err.message
          ? err.message
          : '无法连接服务器，操作未完成，请重试';
      toast.show({ message, tone: 'error' });
    } finally {
      setTogglingId(null);
    }
  }

  const columns: TableColumn<User>[] = [
    {
      key: 'username',
      header: '用户名',
      width: '120px',
      render: (u) => <span className={styles.username}>{u.username}</span>,
    },
    {
      key: 'displayName',
      header: '显示名',
      width: 'minmax(0, 1fr)',
      render: (u) => u.displayName,
    },
    {
      key: 'role',
      header: '角色',
      width: '100px',
      render: (u) => roleLabel(u.role),
    },
    {
      key: 'totpEnabled',
      header: '两步验证',
      width: '110px',
      render: (u) =>
        u.totpEnabled ? (
          <StatusBadge tone="green">已开启</StatusBadge>
        ) : (
          <StatusBadge tone="orange">未开启</StatusBadge>
        ),
    },
    {
      key: 'lastLoginAt',
      header: '上次登录',
      width: '130px',
      render: (u) =>
        u.lastLoginAt ? (
          <span className={styles.monoMuted} title={formatFullTime(u.lastLoginAt)}>
            {formatTime(u.lastLoginAt)}
          </span>
        ) : (
          <span className={styles.monoMuted}>从未登录</span>
        ),
    },
    {
      key: 'status',
      header: '状态',
      width: '110px',
      render: (u) =>
        u.disabled ? <StatusBadge tone="idle">已停用</StatusBadge> : '正常',
    },
    {
      key: 'actions',
      header: '操作',
      width: '44px',
      render: (u) => (
        <Menu
          align="right"
          width={180}
          ariaLabel={`操作：${u.username}`}
          trigger={({ open, toggle, ref, onKeyDown }) => (
            <Button
              ref={ref}
              variant="secondary"
              icon="more"
              iconOnly
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
              onKeyDown={(e) => onKeyDown(e as KeyboardEvent<HTMLButtonElement>)}
            />
          )}
          items={[
            {
              key: 'role',
              label: '改角色',
              onSelect: () => setRoleTarget(u),
            },
            {
              key: 'toggle-disabled',
              label: u.disabled ? '启用' : '停用',
              disabled: togglingId === u.id,
              onSelect: () => void handleToggleDisabled(u),
            },
            {
              key: 'reset-password',
              label: '重置密码',
              onSelect: () => setConfirmAction({ kind: 'reset-password', user: u }),
            },
            {
              key: 'reset-totp',
              label: '重置两步验证',
              onSelect: () => setConfirmAction({ kind: 'reset-totp', user: u }),
            },
            { type: 'separator', key: 'sep' },
            {
              key: 'delete',
              label: '删除',
              danger: true,
              onSelect: () => setDeleteTarget(u),
            },
          ]}
        />
      ),
    },
  ];

  let body: ReactNode;
  if (usersQuery.isPending) {
    body = (
      <Panel>
        <Skeleton lines={4} />
      </Panel>
    );
  } else if (usersQuery.error) {
    body = (
      <Panel>
        <ErrorState
          message={resolveErrorMessage(usersQuery.error)}
          onRetry={() => void usersQuery.refetch()}
        />
      </Panel>
    );
  } else if (!usersQuery.data || usersQuery.data.length === 0) {
    body = (
      <Panel>
        <EmptyState message="暂无用户" />
      </Panel>
    );
  } else {
    body = (
      <>
        <Table
          ariaLabel="用户列表"
          minWidth={860}
          className={styles.table}
          columns={columns}
          rows={usersQuery.data}
          rowKey={(u) => u.id}
        />
        <p className={styles.roleNote}>
          权限说明：管理员拥有全部权限；操作员可使用远程桌面、串口与电源；只读仅可查看状态与日志。
        </p>
      </>
    );
  }

  return (
    <div className={styles.page}>
      <PageHead
        title="用户"
        description="管理可登录本跳板机的账号与权限"
        action={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => setCreateOpen(true)}
          >
            添加用户
          </Button>
        }
      />

      {body}

      <CreateUserDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(pwd) => {
          setCreateOpen(false);
          setTempPassword(pwd);
        }}
      />

      <ChangeRoleDialog
        open={roleTarget !== null}
        onClose={() => setRoleTarget(null)}
        user={roleTarget}
      />

      <UserConfirmDialog
        action={confirmAction}
        onClose={() => setConfirmAction(null)}
        onTempPassword={(pwd) => {
          setConfirmAction(null);
          setTempPassword(pwd);
        }}
      />

      <DeleteUserDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        user={deleteTarget}
      />

      <TempPasswordDialog
        tempPassword={tempPassword}
        onClose={() => setTempPassword(null)}
      />
    </div>
  );
}
