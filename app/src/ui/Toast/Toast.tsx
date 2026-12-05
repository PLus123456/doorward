import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import styles from './Toast.module.css';

export type ToastTone = 'info' | 'success' | 'error';

export interface ToastInput {
  message: string;
  tone?: ToastTone;
}

interface ToastRecord {
  id: string;
  message: string;
  tone: ToastTone;
}

export interface ToastContextValue {
  show: (opts: ToastInput) => string;
  dismiss: (id: string) => void;
}

const MAX_TOASTS = 3;
const AUTO_DISMISS_MS = 5000;

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastRecord[]>([]);
  const seqRef = useRef(0);
  const timersRef = useRef<Map<string, number>>(new Map());

  const clearTimer = useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const dismiss = useCallback(
    (id: string) => {
      clearTimer(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    },
    [clearTimer],
  );

  const show = useCallback(
    ({ message, tone = 'info' }: ToastInput) => {
      const id = `toast-${++seqRef.current}`;

      setToasts((prev) => {
        const overflowCount = prev.length + 1 - MAX_TOASTS;
        if (overflowCount > 0) {
          for (const removed of prev.slice(0, overflowCount)) {
            clearTimer(removed.id);
          }
        }
        const kept = overflowCount > 0 ? prev.slice(overflowCount) : prev;
        return [...kept, { id, message, tone }];
      });

      if (tone !== 'error') {
        const timer = window.setTimeout(() => {
          dismiss(id);
        }, AUTO_DISMISS_MS);
        timersRef.current.set(id, timer);
      }

      return id;
    },
    [clearTimer, dismiss],
  );

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const value = useMemo<ToastContextValue>(
    () => ({ show, dismiss }),
    [show, dismiss],
  );

  const stack =
    toasts.length > 0 ? (
      <div className={styles.stack} aria-live="polite" aria-relevant="additions">
        {toasts.map((item) => {
          const isError = item.tone === 'error';
          return (
            <div
              key={item.id}
              role={isError ? 'alert' : 'status'}
              className={[
                styles.toast,
                isError ? styles.toastError : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {!isError && (
                <span
                  aria-hidden="true"
                  className={[
                    styles.dot,
                    item.tone === 'success' ? styles.dotSuccess : styles.dotInfo,
                  ].join(' ')}
                />
              )}
              <span className={styles.message}>{item.message}</span>
              <button
                type="button"
                className={styles.close}
                onClick={() => dismiss(item.id)}
              >
                关闭
              </button>
            </div>
          );
        })}
      </div>
    ) : null;

  return (
    <ToastContext.Provider value={value}>
      {children}
      {typeof document !== 'undefined' && stack
        ? createPortal(stack, document.body)
        : null}
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast 必须在 ToastProvider 内部调用');
  }
  return ctx;
}
