/**
 * @description MeshCommander
 * @author Ylian Saint-Hilaire
 * @copyright Intel Corporation 2018
 * @license Apache-2.0
 * 修改说明：旧命令转入需要显式配置的新服务。
 */
import('./main.mjs').then(m => m.run()).catch(() => {
  console.error('服务未能启动，请检查配置、数据及主密钥。');
  process.exitCode = 1;
});
