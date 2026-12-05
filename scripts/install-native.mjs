// Installs a user-local host independently of the checkout location. No sudo or startup daemon.
import { mkdirSync, writeFileSync, copyFileSync, chmodSync, accessSync, constants, realpathSync } from 'node:fs';
import { dirname, join, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST } from '../src/shared/commands.js';
const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('npm run native:install -- [--extension-id <Chrome 扩展 ID>] [--cli <lark-cli 绝对路径>]\n默认按当前仓库路径计算未打包扩展 ID；请与 chrome://extensions 核对。支持 macOS / Linux 的 Google Chrome。');
  process.exit(0);
}
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!['--extension-id', '--cli'].includes(args[i]) || !args[i + 1]) throw new Error('参数不正确，使用 --help 查看用法');
  options[args[i]] = args[i + 1];
}
if (!['darwin', 'linux'].includes(process.platform)) throw new Error('当前安装脚本支持 macOS 和 Linux');
const id = options['--extension-id'] || [...createHash('sha256').update(root).digest('hex').slice(0, 32)].map(x => String.fromCharCode(97 + parseInt(x, 16))).join('');
if (!/^[a-p]{32}$/.test(id)) throw new Error('扩展 ID 应为 32 位 a-p 字母，请从 chrome://extensions 复制');
const paths = [...new Set([dirname(process.execPath), ...(process.env.PATH || '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean))];
const executable = file => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };
const cli = options['--cli'] || paths.map(p => join(p, 'lark-cli')).find(executable);
if (options['--cli'] && (!cli?.startsWith('/') || !executable(cli))) throw new Error('--cli 需指定可执行的 lark-cli 绝对路径');
const base = process.platform === 'darwin' ? join(homedir(), 'Library/Application Support/Juyoo/native') : join(homedir(), '.local/share/juyoo/native');
const hostDir = process.platform === 'darwin' ? join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts') : join(homedir(), '.config/google-chrome/NativeMessagingHosts');
const files = ['native/host.mjs', 'native/commands.mjs', 'native/process.mjs', 'native/lark-runner.mjs', 'src/shared/commands.js', 'src/shared/lark.js'];
for (const file of files) {
  const target = join(base, file); mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(join(root, file), target); chmodSync(target, 0o600);
}
writeFileSync(join(base, 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
const origins = [`chrome-extension://${id}/`];
writeFileSync(join(base, 'native/config.json'), JSON.stringify({ cli: cli || null, path: paths.join(delimiter), origins }), { mode: 0o600 });
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
const launcher = join(base, 'juyoo-commands');
writeFileSync(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(base, 'native/host.mjs'))} "$@"\n`, { mode: 0o700 });
chmodSync(launcher, 0o700);
mkdirSync(hostDir, { recursive: true });
const manifest = join(hostDir, `${NATIVE_HOST}.json`);
writeFileSync(manifest, JSON.stringify({ name: NATIVE_HOST, description: 'Juyoo 本地指令连接', path: launcher, type: 'stdio', allowed_origins: origins }, null, 2) + '\n', { mode: 0o600 });
console.log(`已安装 Juyoo 本地搜索连接。\n扩展 ID：${id}${options['--extension-id'] ? '' : '（按当前仓库路径计算，请与 chrome://extensions 核对）'}\n注册文件：${manifest}\n在 chrome://extensions 重新加载 Juyoo，然后输入 /lark 和关键词。\n若尚未登录：lark-cli auth login --scope "search:docs:read"`);
