import { backupData, runArchiveCommand } from './archive.mjs';

await runArchiveCommand('备份', '用法：node tools/ops/backup.mjs <数据目录> <新备份文件> <主密钥文件>', backupData);
