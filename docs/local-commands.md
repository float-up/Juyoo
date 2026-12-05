# 快捷指令、飞书模板与本地程序

在设置中主动添加飞书模板后，新标签页输入 `/lark` 后按空格、Tab 或 Enter 进入飞书搜索；也可以直接输入 `/lark 项目关键词`。仅按 Enter 确认后发起搜索，输入和停顿均不会调用 CLI。结果出现后按 Esc 将焦点移到结果列表，↑↓ 或 J/K 上下选择，Enter 打开，⌘Enter / Ctrl+Enter 在后台打开；Tab 返回搜索框，保留关键词。输入框中的 Enter 始终用于搜索。无结果时 Esc 沿用清空输入 / 退出范围行为。

原有 1.5 秒内双击 Esc 关闭标签页仍可使用：第一次 Esc 可切到结果列表，紧接第二次 Esc 关闭标签页；中间按选择键或 Tab 则取消关闭计时。关闭该设置后仍可用 Esc 切换焦点。

结果显示文档标题、摘要、负责人和更新时间，不把远端文档结果写入扩展常用网址记录。最多展示首屏 20 条；有更多结果时提示缩小搜索范围。不抓取文档正文，不在后台遍历云盘。

## 统一配置

设置 → 快捷指令 → 新增快捷指令，选择执行方式：

- **网站搜索**：填写网站域名和可选站内搜索地址，沿用 `/git` 等用法。
- **本地脚本 / 二进制**：选择“飞书文档搜索”模板，或者“自定义脚本 / 二进制”。

飞书模板可以使用 `/lark`，也可以改成 `/fs` 等自定义别名。两类指令共享名称、编辑、删除与恢复默认操作。默认只有网站快捷词，不预置或迁移补入 `/lark`。添加任意本地指令时都会先检查桥接连通性；未安装则弹窗提醒并阻止保存，填写的内容保留。模板本身不等于已启用。

### 自定义脚本示例

| 字段 | 示例 |
| --- | --- |
| 快捷词 | `tool` |
| 名称 | 我的工具 |
| 执行方式 | 本地脚本 / 二进制 |
| 指令模板 | 自定义脚本 / 二进制 |
| 程序 / 解释器路径 | `/bin/zsh` |
| 参数第一行 | `/Users/you/scripts/tool.sh` |
| 参数第二行 | `{query}` |
| 工作目录 | `/Users/you/workspace`（不填则为用户主目录） |
| 最长执行时间 | 30 秒（可选 5–120 秒） |

保存后输入 `/tool 需要处理的内容`，按 Enter 执行；无参数的指令输入 `/tool` 后按 Enter 即可。模板选择、空格或 Tab 进入范围不会运行脚本。输出只在当前新标签页展示，包含 stdout、stderr 和退出码，不写入历史记录；点击“再次运行”可重复执行。

参数每行是一项，不加引号，也不做 Shell 分词。`{query}` 被替换为完整输入文字；空格、引号、`$()` 等不会自动当作 Shell 语法执行。想运行 Shell 脚本时如示例选择解释器，把脚本路径作为首个参数。若自行配置 `sh -c` 等解释器代码，请将 `{query}` 放在独立位置参数中，不要拼进代码字符串。

程序路径和工作目录支持绝对路径或 `~/`。只有参数允许 `{query}`，搜索文字不能改变执行路径。后台从已保存的快捷指令读取程序配置，页面请求只提交快捷词及输入文字。Lark CLI 对自定义脚本功能不是必需依赖。

自定义指令不会随输入自动执行，不缓存执行结果。执行期间继续编辑、切换指令、关闭页面，或点击取消 / 按 Esc 会终止任务；已经产生的外部操作不会被撤销。程序 stdin 关闭，不支持交互式终端，也不适合启动永久后台服务。

## 首次安装

Chrome 扩展不能直接运行本机程序，需要一次性安装本地连接。当前安装器支持 macOS / Linux 的 Google Chrome，依赖 Node.js 22+。使用飞书模板还需要已安装的 `lark-cli`，只执行自定义脚本则无需安装它。

1. 如需飞书模板，安装 Lark CLI：`npm install -g @larksuite/cli`。如果已有参考项目的可用 CLI，可直接复用。
2. 在 `chrome://extensions` 找到 Juyoo 的扩展 ID。
3. 在 Juyoo 仓库根目录执行：

   ```sh
   npm run native:install -- --extension-id <扩展ID>
   ```

   快捷指令编辑器切到本地执行方式后，展开“首次连接与使用帮助”即可复制带实际扩展 ID 的安装命令。省略 ID 时按当前仓库真实路径计算未打包扩展 ID；使用 manifest key、不同加载路径或商店版本时必须显式传 ID。
4. 在 `chrome://extensions` 重新加载 Juyoo，确认 `nativeMessaging` 权限变更。
5. 尚未登录或缺少权限时，在终端运行：

   ```sh
   lark-cli auth login --scope "search:docs:read"
   ```

   完成浏览器授权后回到 `/lark` 点击“重试搜索”。只使用用户身份，不回退到机器人身份。

安装器复制桥接代码到用户数据目录，使用当前 Node 和 CLI 的绝对路径，不依赖浏览器启动时的 PATH。可用 `--cli /absolute/path/to/lark-cli` 指定 CLI。移动源码目录不会破坏已安装 host；更换扩展 ID、更新 host 代码或迁移 Node/CLI 安装位置后，需要重新运行安装命令。

安装过程中不会运行登录、启动守护服务或更改 shell 启动文件。

## 按配置启用与检测

没有配置本地指令时，扩展不启动桥接。用户添加、保存任何本地指令（包括飞书模板和自定义二进制）前，都必须通过桥接检测；检测失败会弹窗给出安装命令，并阻止保存。安装后点击重新检测，成功后回到编辑器保存。检查仅使用协议握手，不执行 CLI 或用户脚本。

只要已保存配置中存在本地指令，后台启动和配置变更时就会启动共享桥接，新标签页也会检查连接；不以是否实际搜索/执行作为启用依据。缺失时弹窗提醒，同批检查共享连接并只由一个页面提示；手动保存时仍会明确提示和阻止。无五分钟失败缓存、无自动重试轮询，重新检测会立即尝试。

配置存在时共享桥接保持连接，不按一分钟空闲退出；删除全部本地指令后取消待处理任务并断开桥接。Chrome 关闭或扩展卸载/重载导致连接关闭时，本地进程清理子进程后退出。Lark CLI 仍只在用户按 Enter 搜索时运行。

预期的断线错误通过 `runtime.lastError` 处理，不主动打印控制台错误；浏览器自身开启的诊断日志仍由 Chrome 控制。

## 故障与授权指引

| 状态 | 处理 |
| --- | --- |
| 未找到本地连接 / 无权连接 | 复制设置中的安装命令，确认扩展 ID 与 `allowed_origins` 一致，然后重试 |
| 未安装 CLI / 无法执行 | 安装 CLI；检查执行权限和 Node 路径，再运行安装命令 |
| CLI 未配置 | 在终端运行 `lark-cli config init` 完成应用配置 |
| 未登录 / 令牌过期 / 授权被撤销 | 运行上述最小范围授权命令，完成后点击重试 |
| 缺少 scope | 授权 `search:docs:read`；若应用未开通该权限，让管理员开通并发布后再授权 |
| 其他权限 / 可见范围问题 | `lark-cli auth status --json --verify`；检查应用权限、用户身份和资源可见范围 |
| 经常登录过期 | 检查是否缺少 refresh token；让管理员检查刷新用户令牌权限并发布，不反复自动发起登录 |
| 搜索词过长 | 最多 30 个 Unicode 字符，中文每字计 1 个，不会静默截断 |
| 网络错误 / 超时 / 限流 | 检查网络或稍后手动重试；不做循环重试 |
| CLI 输出格式不兼容 | `lark-cli update` 后重试 |

错误信封从 stderr 解析，成功信封从 stdout 解析，成功条件为 `ok: true`。只向页面传递预定义错误代码和指引，不回传原始 stderr、凭据或任意可执行的服务端 hint。程序不会替用户执行授权，也不会弹出终端或授权窗口。安装或鉴权错误不会自动重试，继续输入也不会启动 CLI；按 Enter 或点击重试才再次执行。

## 通用架构与扩展指令

```text
newtab command-client → background commands broker → com.juyoo.commands
                                                    ↓
                                         native command registry
                                                    ↓
                                          bounded process runner
                                                    ↓
                                           registered CLI binary
```

- `src/shared/commands.js`：浏览器和 host 共用的指令注册表，包含 ID、快捷词、参数校验、超时、防抖和缓存策略。
- `src/newtab/command-client.js`：通用请求生命周期；`request(payload)`、`reset()`、等待/执行/结果/错误状态，不包含 Lark 业务逻辑。
- `src/background/commands.js`：共享一个 native port，校验新标签页来源，跨页面分配请求 ID，转发取消、超时和断线事件。
- `native/host.mjs`：JSON 帧协议、有界队列、TTL/LRU 缓存，分发注册指令。
- `native/commands.mjs`：服务端执行器注册表；只有这里能选择程序及构造 argv。
- `native/process.mjs`：通用子进程执行，异步排空 stdout/stderr、超时、输出限制、进程组取消及清理。
- `native/lark-runner.mjs`、`src/shared/lark.js`：Lark 命令、输出转换、鉴权错误分类与用户指引。

普通脚本/二进制可直接在设置中配置，无需改代码。若需要像飞书一样的结构化结果或专属鉴权指引，再在共享注册表与 host 注册表添加模板及其结果渲染，并更新安装器的适配器文件清单。调用约定为：

```js
{ type: 'execute', id: 1, command: 'lark.search', payload: { query: '项目' }, fresh: false }
// Reply:
{ id: 1, data: { results: [], hasMore: false } }
// Or:
{ id: 1, error: 'AUTH_REQUIRED' }
// Cancellation:
{ type: 'cancel', id: 1 }
```

当前飞书模板和自定义模板均为 `automatic: false`，只在显式提交后执行。若将来增加适合即时查询的轻量只读模板，可单独标记 `automatic: true`。会产生写入/副作用的未来指令必须使用显式提交动作，不得随输入自动执行；通常设置 `cacheTtl: 0`。自定义执行器只接收后台从本地保存设置解析的配置，不采用搜索输入指定的二进制路径或环境变量。

## 资源预算

- 未配置本地指令时不启动 host；保存前先检测，已有本地配置时启动并共享连接。
- 每个新标签页最多一个请求；跨标签页共用一个 native host，每个 host 同时只跑一个 CLI，待执行队列最多 16 个。
- 每次输入立即取消旧请求；取消使用 SIGTERM，400ms 后仍未退出则对进程组发 SIGKILL。离开范围、页面离开或卸载或连接关闭会释放请求和监听器。
- 飞书 CLI 执行超时 20s，浏览器侧总等待上限 25s，页面兜底 27s；自定义指令执行上限由设置决定（5–120s），后台总等待上限 125s、页面兜底 127s。繁忙时排队也计入总等待时间。
- 飞书 stdout 上限 2MiB，自定义指令 stdout 上限 64KiB；stderr 上限 64KiB，转换后响应上限 256KiB，输出背压缓冲上限 1MiB。
- 缓存最多 32 项、TTL 60s，查询相同的多个页面可复用结果；重试绕过缓存，鉴权失败清空缓存。缓存仅在内存，不写磁盘。
- 已配置本地指令时保持 host 连接；移除全部本地配置或关闭浏览器会断开。仅检测后未保存配置的临时连接空闲 60s 退出，host 的非持久连接另有 5 分钟兜底。关闭 stdin / SIGTERM / SIGINT 会取消 CLI 并退出。
- Juyoo 不写查询、文档或认证日志，自定义脚本自身的文件操作由其代码决定；不启动固定端口 HTTP 服务。

这些是可测试的资源边界，不能替代长期真实浏览器运行的内存观察。Node/CLI 的实际常驻内存取决于本机版本；Lark CLI 按查询短暂启动，host 生命周期由本地指令配置和 Chrome 连接管理。

## 安装位置与卸载

macOS：

- 注册：`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.juyoo.commands.json`
- 程序：`~/Library/Application Support/Juyoo/native/`

Linux：

- 注册：`~/.config/google-chrome/NativeMessagingHosts/com.juyoo.commands.json`
- 程序：`~/.local/share/juyoo/native/`

卸载时关闭 Juyoo 新标签页，删除上述注册文件及 Juyoo 的 native 目录即可；不会删除 Lark CLI 或其登录信息。自定义 Chrome user-data-dir、其他 Chromium 浏览器和 Windows 尚需对应注册安装支持。
