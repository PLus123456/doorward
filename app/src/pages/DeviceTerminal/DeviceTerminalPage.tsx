import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CloseInfo,
  DeviceDetail,
  LinkState,
  LinkStats,
  TerminalSession,
} from '@contract';
import { formatBytes, formatElapsed } from '../../lib/format';
import { powerStateLabel } from '../../lib/words';
import { getSdk } from '../../sdk';
import { DevicePageShell } from '../../shell/DevicePageShell';
import { PasteTextDialog } from '../../shell/PasteTextDialog';
import { PowerConfirmDialog } from '../../shell/PowerConfirmDialog';
import { Button, Menu, StatusBadge } from '../../ui';
import type { BadgeTone, MenuItem } from '../../ui';
import styles from './DeviceTerminalPage.module.css';

const SPECIAL_KEY_ITEMS: ReadonlyArray<{ combo: string; label: string }> = [
  { combo: 'esc', label: 'Esc' },
  { combo: 'f2', label: 'F2' },
  { combo: 'f9', label: 'F9' },
  { combo: 'f10', label: 'F10' },
  { combo: 'f12', label: 'F12' },
  { combo: 'del', label: 'Del' },
];

function statusBadgeInfo(linkState: LinkState | null): {
  tone: BadgeTone;
  label: string;
} {
  switch (linkState) {
    case 'connected':
      return { tone: 'accent', label: '已连接' };
    case 'connecting':
      return { tone: 'idle', label: '连接中' };
    default:
      return { tone: 'idle', label: '未连接' };
  }
}

interface TerminalStageProps {
  detail: DeviceDetail;
  onNoteChange: (note: string | null) => void;
}

/** 单台设备的串口终端舞台与工具条（随设备 ID 切换重建并清理旧会话） */
function TerminalStage({ detail, onNoteChange }: TerminalStageProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  const terminalSessionRef = useRef<TerminalSession | null>(null);
  const terminalUnsubRef = useRef<(() => void) | null>(null);

  const [session, setSession] = useState<TerminalSession | null>(null);
  const [linkState, setLinkState] = useState<LinkState | null>(null);
  const [closeInfo, setCloseInfo] = useState<CloseInfo | undefined>(undefined);
  const [sdkError, setSdkError] = useState<string | null>(null);
  const [stats, setStats] = useState<LinkStats | null>(null);

  const [powerDialogOpen, setPowerDialogOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);

  const closeTerminalSession = useCallback(() => {
    terminalUnsubRef.current?.();
    terminalUnsubRef.current = null;
    if (terminalSessionRef.current) {
      terminalSessionRef.current.close();
      terminalSessionRef.current = null;
    }
  }, []);

  const startTerminalConnection = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;

    // 新建连接前关闭同标签页旧连接
    closeTerminalSession();
    setSdkError(null);
    setStats(null);

    let nextSession: TerminalSession;
    try {
      nextSession = getSdk().openTerminal({
        deviceId: detail.id,
        container,
      });
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : '无法启动串口终端连接。';
      setSession(null);
      setLinkState('closed');
      setCloseInfo({ reason: 'error', message });
      setSdkError(message);
      return;
    }

    terminalSessionRef.current = nextSession;
    setSession(nextSession);

    const unsubState = nextSession.onState((nextState, info) => {
      setLinkState(nextState);
      setCloseInfo(info);
      if (nextState === 'closed') {
        setStats(null);
      }
    });

    const unsubStats = nextSession.onStats((s) => {
      setStats(s);
    });

    terminalUnsubRef.current = () => {
      unsubState();
      unsubStats();
    };
  }, [closeTerminalSession, detail.id]);

  // 首次进入或设备电源变为开机/未知且尚未建立会话时自动连接
  useEffect(() => {
    if (
      !terminalSessionRef.current &&
      !sdkError &&
      (detail.power.state === 'on' || detail.power.state === 'unknown')
    ) {
      startTerminalConnection();
    }
  }, [detail.power.state, sdkError, startTerminalConnection]);

  // 离开页面、切设备或关闭标签页时关闭终端连接并清空页头连接信息
  useEffect(() => {
    const handleBeforeUnload = () => {
      closeTerminalSession();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      closeTerminalSession();
      onNoteChange(null);
    };
  }, [closeTerminalSession, onNoteChange]);

  // 同步连接统计到设备页头第二行右侧
  useEffect(() => {
    if (linkState === 'connected' && stats) {
      onNoteChange(
        `已连 ${formatElapsed(stats.connectedMs)} · 收 ${formatBytes(stats.bytesIn)} · 发 ${formatBytes(stats.bytesOut)}`,
      );
    } else {
      onNoteChange(null);
    }
  }, [linkState, stats, onNoteChange]);

  const isConnected = linkState === 'connected';
  const badge = statusBadgeInfo(linkState);

  const specialKeyItems: MenuItem[] = SPECIAL_KEY_ITEMS.map((item) => ({
    key: item.combo,
    label: item.label,
    onSelect: () => session?.sendKeys(item.combo),
  }));

  const canPowerOn = detail.availablePowerActions.includes('on');
  const isPowerOffLike =
    detail.power.state === 'off' ||
    detail.power.state === 'sleep' ||
    detail.power.state === 'hibernate';

  return (
    <>
      <div data-surface="dark" className={styles.stageWrap}>
        <div className={styles.stage}>
          <div
            ref={containerRef}
            role="region"
            aria-label="串口终端"
            className={
              isConnected ? styles.terminalContainer : styles.terminalHidden
            }
            onClick={() => session?.focus()}
          />

          {linkState === null && isPowerOffLike && (
            <div className={styles.stateOverlay}>
              <p className={styles.stateText}>
                {`这台机器现在是${powerStateLabel(detail.power.state)}，没有输出。`}
              </p>
              <div className={styles.stateActions}>
                {canPowerOn ? (
                  <Button
                    variant="primary"
                    onDark
                    icon="power"
                    onClick={() => setPowerDialogOpen(true)}
                  >
                    开机
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  onDark
                  onClick={startTerminalConnection}
                >
                  仍然连接
                </Button>
              </div>
            </div>
          )}

          {linkState === 'connecting' && (
            <div className={styles.stateOverlay}>
              <div className={styles.spinner} aria-hidden="true" />
              <p className={styles.stateText}>正在连接…</p>
              <div className={styles.stateActions}>
                <Button
                  variant="secondary"
                  onDark
                  onClick={() => session?.close()}
                >
                  取消
                </Button>
              </div>
            </div>
          )}

          {linkState === 'closed' && (
            <div className={styles.stateOverlay}>
              <p className={styles.stateText}>
                {closeInfo?.reason === 'user'
                  ? '已断开。'
                  : closeInfo?.message || sdkError || '连接已断开。'}
              </p>
              <div className={styles.stateActions}>
                <Button
                  variant="primary"
                  onDark
                  onClick={startTerminalConnection}
                >
                  重新连接
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className={styles.toolbar}>
          <StatusBadge onDark tone={badge.tone} className={styles.statusBadge}>
            {badge.label}
          </StatusBadge>

          <Button
            variant="ghost"
            onDark
            icon="keyboard"
            disabled={!isConnected}
            onClick={() => session?.sendKeys('ctrl+c')}
          >
            Ctrl+C
          </Button>

          <Menu
            direction="up"
            align="left"
            width={180}
            label="特殊按键"
            ariaLabel="特殊按键"
            triggerProps={{
              variant: 'ghost',
              onDark: true,
              rightIcon: 'chevron-down',
              disabled: !isConnected,
            }}
            items={specialKeyItems}
          />

          <Button
            variant="ghost"
            onDark
            icon="clipboard"
            disabled={!isConnected}
            onClick={() => setPasteOpen(true)}
          >
            粘贴文字
          </Button>

          <Button
            variant="danger-quiet"
            onDark
            disabled={!isConnected}
            className={styles.disconnectBtn}
            onClick={() => session?.close()}
          >
            断开
          </Button>
        </div>
      </div>

      <PowerConfirmDialog
        open={powerDialogOpen}
        onClose={() => setPowerDialogOpen(false)}
        device={detail}
        action="on"
      />

      <PasteTextDialog
        open={pasteOpen}
        onClose={() => setPasteOpen(false)}
        onSend={(text) => session?.typeText(text)}
      />
    </>
  );
}

/** 串口终端页面（/devices/:id/terminal） */
export function DeviceTerminalPage() {
  const [connectionNote, setConnectionNote] = useState<string | null>(null);

  return (
    <DevicePageShell activeTab="terminal" note={connectionNote}>
      {(detail) => (
        <TerminalStage
          key={detail.id}
          detail={detail}
          onNoteChange={setConnectionNote}
        />
      )}
    </DevicePageShell>
  );
}
