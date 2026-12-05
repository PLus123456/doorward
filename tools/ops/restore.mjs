import { restoreData, runArchiveCommand } from './archive.mjs';

await runArchiveCommand('恢复', '用法：node tools/ops/restore.mjs <备份文件> <新数据目录> <原主密钥文件>', restoreData);
