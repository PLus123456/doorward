import { Button } from '../Button';
import { Icon } from '../Icon';
import styles from './ErrorState.module.css';

export interface ErrorStateProps {
  message: string;
  onRetry?: () => void;
  className?: string;
}

export function ErrorState({ message, onRetry, className }: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={[styles.root, className].filter(Boolean).join(' ')}
    >
      <span className={styles.icon} aria-hidden="true">
        <Icon name="warn" />
      </span>
      <p className={styles.message}>{message}</p>
      {onRetry && (
        <Button variant="secondary" onClick={onRetry}>
          再试一次
        </Button>
      )}
    </div>
  );
}
