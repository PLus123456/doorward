import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, MouseEvent as ReactMouseEvent } from 'react';
import type {
  CloseInfo,
  DesktopQuality,
  DesktopSession,
  DeviceDetail,
  LinkState,
  LinkStats,
  MediaSession,
} from '@contract';
import { formatBytes, formatElapsed } from '../../lib/format';
import { powerStateLabel, qualityLabel } from '../../lib/words';
import { getSdk } from '../../sdk';
import { DevicePageShell } from '../../shell/DevicePageShell';
import { PasteTextDialog } from '../../shell/PasteTextDialog';
import { PowerConfirmDialog } from '../../shell/PowerConfirmDialog';
import { Button, Menu, StatusBadge, useToast } from '../../ui';
import type { BadgeTone, MenuItem } from '../../ui';
import { MountMediaDialog } from './MountMediaDialog';
import styles from './DeviceDesktopPage.module.css';

type DesktopStats = LinkStats & { width: number; height: number };

const SPECIAL_KEY_ITEMS: ReadonlyArray<{ combo: string; label: string }> = [
  { combo: 'esc', label: 'Esc' },
  { combo: 'f2', label: 'F2' },
  { combo: 'f9', label: 'F9' },
  { combo: 'f10', label: 'F10' },
  { combo: 'f12', label: 'F12' },
  { combo: 'del', label: 'Del' },
  { combo: 'win', label: 'Win' },
  { combo: 'alt+tab', label: 'Alt+Tab' },
  { combo: 'alt+f4', label: 'Alt+F4' },
  { combo: 'ctrl+alt+f1', label: 'Ctrl+Alt+F1' },
  { combo: 'ctrl+alt+f2', label: 'Ctrl+Alt+F2' },
  { combo: 'ctrl+alt+f7', label: 'Ctrl+Alt+F7' },
];

const QUALITY_OPTIONS: ReadonlyArray<DesktopQuality> = [
  'color64k',
  'color256',
  'gray',
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatScreenshotName(deviceName: string, now: Date = new Date()): string {
  const safeName = deviceName.replace(/[/\\:*?"<>|]/g, '_').trim() || 'desktop';
  const y = now.getFullYear();
  const m = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  return `${safeName}-${y}${m}${d}-${hh}${mm}${ss}.png`;
}

function statusBadgeInfo(linkState: LinkState | null): {
  tone: BadgeTone;
  label: string;
} {
  switch (linkState) {
    case 'connected':
      return { tone: 'accent', label: '已连接' };
    case 'connecting':
      return { tone: 'idle', label: '连接中' };
    case 'consent':
      return { tone: 'orange', label: '等待确认' };
    default:
      return { tone: 'idle', label: '未连接' };
  }
}

interface DesktopStageProps {
  detail: DeviceDetail;
  onNoteChange: (note: string | null) => void;
}

/** 单台设备的远程桌面舞台与工具条（随设备 ID 切换重建并清理旧会话） */
function DesktopStage({ detail, onNoteChange }: DesktopStageProps) {
  const toast = useToast();

  const stageWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const desktopSessionRef = useRef<DesktopSession | null>(null);
  const desktopUnsubRef = useRef<(() => void) | null>(null);
  const mediaSessionRef = useRef<MediaSession | null>(null);
  const mediaUnsubRef = useRef<(() => void) | null>(null);
  const fsHideTimerRef = useRef<number | null>(null);

  const [session, setSession] = useState<DesktopSession | null>(null);
  const [linkState, setLinkState] = useState<LinkState | null>(null);
  const [closeInfo, setCloseInfo] = useState<CloseInfo | undefined>(undefined);
  const [sdkError, setSdkError] = useState<string | null>(null);
  const [stats, setStats] = useState<DesktopStats | null>(null);
  const [consentCode, setConsentCode] = useState('');
  const [, refreshQuality] = useReducer((n: number) => n + 1, 0);

  const [mediaState, setMediaState] = useState<LinkState | null>(null);
  const [mediaReads, setMediaReads] = useState(0);

  const [powerDialogOpen, setPowerDialogOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [mountOpen, setMountOpen] = useState(false);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fsToolbarVisible, setFsToolbarVisible] = useState(false);

  const closeDesktopSession = useCallback(() => {
    desktopUnsubRef.current?.();
    desktopUnsubRef.current = null;
    if (desktopSessionRef.current) {
      desktopSessionRef.current.close();
      desktopSessionRef.current = null;
    }
  }, []);

  const closeMediaSession = useCallback(() => {
    mediaUnsubRef.current?.();
    mediaUnsubRef.current = null;
    if (mediaSessionRef.current) {
      mediaSessionRef.current.close();
      mediaSessionRef.current = null;
    }
    setMediaState(null);
    setMediaReads(0);
  }, []);

  const startDesktopConnection = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // 新建连接前关闭同标签页旧连接
    closeDesktopSession();
    setSdkError(null);
    setStats(null);
    setConsentCode('');

    let nextSession: DesktopSession;
    try {
      nextSession = getSdk().openDesktop({
        deviceId: detail.id,
        canvas,
      });
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : '无法启动远程桌面连接。';
      setSession(null);
      setLinkState('closed');
      setCloseInfo({ reason: 'error', message });
      setSdkError(message);
      return;
    }

    desktopSessionRef.current = nextSession;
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

    desktopUnsubRef.current = () => {
      unsubState();
      unsubStats();
    };
  }, [closeDesktopSession, detail.id]);

  // 首次进入或设备电源变为开机/未知且尚未建立会话时自动连接
  useEffect(() => {
    if (
      !desktopSessionRef.current &&
      !sdkError &&
      (detail.power.state === 'on' || detail.power.state === 'unknown')
    ) {
      startDesktopConnection();
    }
  }, [detail.power.state, sdkError, startDesktopConnection]);

  // 离开页面、切路由或关闭标签页时关闭桌面与镜像连接，清空页头连接信息
  useEffect(() => {
    const handleBeforeUnload = () => {
      closeDesktopSession();
      closeMediaSession();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      closeDesktopSession();
      closeMediaSession();
      if (fsHideTimerRef.current !== null) {
        window.clearTimeout(fsHideTimerRef.current);
        fsHideTimerRef.current = null;
      }
      onNoteChange(null);
    };
  }, [closeDesktopSession, closeMediaSession, onNoteChange]);

  // 同步连接统计到设备页头第二行右侧
  useEffect(() => {
    if (linkState === 'connected' && stats) {
      onNoteChange(
        `已连 ${formatElapsed(stats.connectedMs)} · ${stats.width} × ${stats.height} · 收 ${formatBytes(stats.bytesIn)}`,
      );
    } else {
      onNoteChange(null);
    }
  }, [linkState, stats, onNoteChange]);

  // 监听全屏状态变化（非键盘事件）
  useEffect(() => {
    const handleFullscreenChange = () => {
      const active =
        Boolean(stageWrapRef.current) &&
        document.fullscreenElement === stageWrapRef.current;
      setIsFullscreen(active);
      if (!active) {
        setFsToolbarVisible(false);
        if (fsHideTimerRef.current !== null) {
          window.clearTimeout(fsHideTimerRef.current);
          fsHideTimerRef.current = null;
        }
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, []);

  const handleConsentSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!session || consentCode.trim().length === 0) return;
    session.submitConsentCode(consentCode);
  };

  const handleScreenshot = async () => {
    if (!session) return;
    try {
      const blob = await session.screenshot();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      try {
        link.href = url;
        link.download = formatScreenshotName(detail.name);
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : '截图保存失败。';
      toast.show({ tone: 'error', message });
    }
  };

  const handleMountMedia = (files: { cdrom?: File; floppy?: File }) => {
    closeMediaSession();
    setMediaReads(0);

    let nextMedia: MediaSession;
    try {
      nextMedia = getSdk().mountMedia({
        deviceId: detail.id,
        cdrom: files.cdrom,
        floppy: files.floppy,
      });
    } catch (err) {
      const message =
        err instanceof Error && err.message ? err.message : '挂载镜像失败。';
      toast.show({ tone: 'error', message });
      setMediaState(null);
      return;
    }

    mediaSessionRef.current = nextMedia;

    const unsubState = nextMedia.onState((nextState, info) => {
      setMediaState(nextState);
      if (nextState === 'closed') {
        mediaUnsubRef.current?.();
        mediaUnsubRef.current = null;
        mediaSessionRef.current = null;
        setMediaReads(0);
        if (info && info.reason !== 'user') {
          toast.show({
            tone: 'error',
            message: info.message || '镜像挂载已断开。',
          });
        }
      }
    });

    const unsubStats = nextMedia.onStats((s) => {
      setMediaReads(s.reads);
    });

    mediaUnsubRef.current = () => {
      unsubState();
      unsubStats();
    };
  };

  const handleToggleFullscreen = async () => {
    const el = stageWrapRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen();
      } else if (typeof el.requestFullscreen === 'function') {
        await el.requestFullscreen();
      }
    } catch {
      // 浏览器不允许或不支持全屏时保持当前状态
    }
  };

  const handleStageMouseMove = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!isFullscreen) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.bottom - e.clientY <= 64) {
      setFsToolbarVisible(true);
      if (fsHideTimerRef.current !== null) {
        window.clearTimeout(fsHideTimerRef.current);
      }
      fsHideTimerRef.current = window.setTimeout(() => {
        fsHideTimerRef.current = null;
        setFsToolbarVisible(false);
      }, 3000);
    }
  };

  const isConnected = linkState === 'connected';
  const currentQuality: DesktopQuality = session?.quality ?? 'color64k';
  const badge = statusBadgeInfo(linkState);
  const aspectRatioCss = stats ? `${stats.width} / ${stats.height}` : '16 / 9';
  const aspectRatioNum = stats && stats.height > 0 ? stats.width / stats.height : 16 / 9;

  const specialKeyItems: MenuItem[] = SPECIAL_KEY_ITEMS.map((item) => ({
    key: item.combo,
    label: item.label,
    onSelect: () => session?.sendKeys(item.combo),
  }));

  const qualityItems: MenuItem[] = QUALITY_OPTIONS.map((q) => ({
    key: q,
    label: qualityLabel(q),
    active: currentQuality === q,
    onSelect: () => {
      if (!session) return;
      session.setQuality(q);
      refreshQuality();
    },
  }));

  const unmountItems: MenuItem[] = [
    {
      key: 'unmount',
      label: '卸载',
      onSelect: () => closeMediaSession(),
    },
  ];

  const isPowerOffLike =
    detail.power.state === 'off' ||
    detail.power.state === 'sleep' ||
    detail.power.state === 'hibernate';

  const stageStyle = {
    aspectRatio: isFullscreen ? undefined : aspectRatioCss,
    '--desktop-ar': String(aspectRatioNum),
  } as CSSProperties;

  return (
    <>
      <div
        ref={stageWrapRef}
        data-surface="dark"
        className={[
          styles.stageWrap,
          isFullscreen ? styles.stageWrapFullscreen : '',
        ]
          .filter(Boolean)
          .join(' ')}
        onMouseMove={handleStageMouseMove}
      >
        <div
          className={[styles.stage, isFullscreen ? styles.stageFullscreen : '']
            .filter(Boolean)
            .join(' ')}
          style={stageStyle}
        >
          <canvas
            ref={canvasRef}
            tabIndex={0}
            aria-label={
              stats
                ? `远程画面，${stats.width} × ${stats.height}`
                : '远程画面'
            }
            className={
              isConnected
                ? [
                    styles.canvas,
                    isFullscreen ? styles.canvasFullscreen : '',
                  ]
                    .filter(Boolean)
                    .join(' ')
                : styles.canvasHidden
            }
          />

          {linkState === null && isPowerOffLike && (
            <div className={styles.stateOverlay}>
              <p className={styles.stateText}>
                {`这台机器现在是${powerStateLabel(detail.power.state)}，没有画面。`}
              </p>
              <div className={styles.stateActions}>
                <Button
                  variant="primary"
                  onDark
                  icon="power"
                  onClick={() => setPowerDialogOpen(true)}
                >
                  开机
                </Button>
                <Button
                  variant="secondary"
                  onDark
                  onClick={startDesktopConnection}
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

          {linkState === 'consent' && (
            <div className={styles.stateOverlay}>
              <p className={styles.stateText}>
                对面的屏幕上显示了 6 位数字，输入它才能继续。
              </p>
              <form
                className={styles.consentForm}
                onSubmit={handleConsentSubmit}
              >
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  aria-label="6 位数字"
                  placeholder="6 位数字"
                  className={styles.consentInput}
                  value={consentCode}
                  onChange={(e) => setConsentCode(e.target.value)}
                />
                <Button
                  type="submit"
                  variant="primary"
                  onDark
                  disabled={consentCode.trim().length === 0}
                >
                  确定
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onDark
                  onClick={() => session?.cancelConsent()}
                >
                  取消
                </Button>
              </form>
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
                  onClick={startDesktopConnection}
                >
                  重新连接
                </Button>
              </div>
            </div>
          )}
        </div>

        <div
          className={[
            styles.toolbar,
            isFullscreen ? styles.toolbarFullscreen : '',
            isFullscreen && !fsToolbarVisible ? styles.toolbarHidden : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <StatusBadge onDark tone={badge.tone} className={styles.statusBadge}>
            {badge.label}
          </StatusBadge>

          <Button
            variant="ghost"
            onDark
            icon="keyboard"
            disabled={!isConnected}
            onClick={() => session?.sendCtrlAltDel()}
          >
            Ctrl+Alt+Del
          </Button>

          <Menu
            direction="up"
            align="left"
            width={200}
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
            variant="ghost"
            onDark
            icon="camera"
            disabled={!isConnected}
            onClick={() => void handleScreenshot()}
          >
            截图
          </Button>

          {mediaState === 'connected' ? (
            <Menu
              direction="up"
              align="left"
              width={160}
              label={`镜像已挂载 · 读了 ${mediaReads} 次`}
              ariaLabel="镜像已挂载"
              triggerProps={{
                variant: 'ghost',
                onDark: true,
                active: true,
                icon: 'disc',
                rightIcon: undefined,
                disabled: !isConnected,
              }}
              items={unmountItems}
            />
          ) : (
            <Button
              variant="ghost"
              onDark
              icon="disc"
              loading={mediaState === 'connecting'}
              disabled={!isConnected}
              onClick={() => setMountOpen(true)}
            >
              挂载镜像
            </Button>
          )}

          <Menu
            direction="up"
            align="left"
            width={160}
            label={`画质：${qualityLabel(currentQuality)}`}
            ariaLabel="画质"
            triggerProps={{
              variant: 'ghost',
              onDark: true,
              rightIcon: 'chevron-down',
              disabled: !isConnected,
            }}
            items={qualityItems}
          />

          <Button
            variant="ghost"
            onDark
            icon="fullscreen"
            disabled={!isConnected}
            className={styles.fullscreenBtn}
            onClick={() => void handleToggleFullscreen()}
          >
            全屏
          </Button>

          <Button
            variant="danger-quiet"
            onDark
            disabled={!isConnected}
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

      <MountMediaDialog
        open={mountOpen}
        onClose={() => setMountOpen(false)}
        onMount={handleMountMedia}
      />
    </>
  );
}

/** 远程桌面页面（/devices/:id/desktop） */
export function DeviceDesktopPage() {
  const [connectionNote, setConnectionNote] = useState<string | null>(null);

  return (
    <DevicePageShell activeTab="desktop" note={connectionNote}>
      {(detail) => (
        <DesktopStage
          key={detail.id}
          detail={detail}
          onNoteChange={setConnectionNote}
        />
      )}
    </DevicePageShell>
  );
}
