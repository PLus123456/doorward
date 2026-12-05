import { Button } from '../Button';
import styles from './Pager.module.css';

export interface PagerProps {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (nextPage: number) => void;
  className?: string;
}

export function Pager({
  page,
  pageSize,
  total,
  onPageChange,
  className,
}: PagerProps) {
  const totalPages = pageSize > 0 ? Math.max(1, Math.ceil(total / pageSize)) : 1;
  const currentPage = Math.min(Math.max(1, page), totalPages);

  return (
    <nav
      aria-label="分页"
      className={[styles.pager, className].filter(Boolean).join(' ')}
    >
      <Button
        variant="secondary"
        disabled={currentPage <= 1}
        onClick={() => onPageChange(currentPage - 1)}
      >
        上一页
      </Button>
      <span className={styles.info}>
        第 {currentPage} 页，共 {totalPages} 页
      </span>
      <Button
        variant="secondary"
        disabled={currentPage >= totalPages}
        onClick={() => onPageChange(currentPage + 1)}
      >
        下一页
      </Button>
    </nav>
  );
}
