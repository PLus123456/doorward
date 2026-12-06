import { randomUUID } from 'node:crypto';

export function beginAuditOperation(audit, { type, summary, details, device }) {
  const operationId = randomUUID();
  audit(type, `${summary}（等待结果）`, true, { ...details, operationId, phase: 'requested' }, device);
  return (outcome, result) => {
    const ok = outcome === 'succeeded' || outcome === 'accepted';
    audit(type, summary, ok, { ...details, ...result, operationId, phase: 'result', outcome }, device);
  };
}

export function auditStateChange(audit, event, apply, afterCommit) {
  const finish = beginAuditOperation(audit, event);
  let result;
  let installed = false;
  try {
    try {
      result = apply();
      installed = true;
    } catch (error) {
      // 状态可能已重命名到目标位置，但未确认目录已落盘。
      installed = error?.installed === true;
      throw error;
    } finally {
      if (installed) afterCommit?.();
    }
  } catch (error) {
    finish(installed ? 'unknown' : 'failed');
    throw error;
  }
  finish('succeeded');
  return result;
}
