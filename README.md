<img src="./icon.png" width="72" height="72" alt="">

# 小爱音箱 · 语音问答

用原厂小爱音箱 Pro（LX06）向 DeepSeek Harness（DSH）提问。在 DSH 里为音箱选模型，成功的问答会留在同一个专用会话。无需刷机。

[安装](#安装) · [连接音箱](#连接音箱) · [隐私和限制](#隐私和限制) · [English](#english) · [MIT](./LICENSE)

| 模式 | 唤醒后怎么说 | 插件怎么处理 |
| --- | --- | --- |
| 默认 | “问管家，月亮为什么有圆缺？” | 去掉前缀，向选定模型请求一次简短回答 |
| 补答 | “月亮为什么有圆缺？” | 对部分知识问句，先检查小爱是否回答。播报前再检查一次 |
| 试运行 | 任一模式下的示例问句 | 只在终端提示是否符合转发条件，不请求模型、不提交播报 |

插件使用小米云端已有的文字识别记录，回应会以“管家回答”开头。它不接管唤醒词，不关闭原版小爱，也不发送停止播放或音量指令。小爱返回的记录可能延迟、缺失或不完整，**仍可能双答或漏答**。指定前缀意味着主动请求模型回答。

## 安装

需要 Node.js 24+、pnpm 和支持插件的 DSH Web。请在 DSH 所在的机器上，用运行 DSH 的系统账号执行命令。以下三种安装方式任选一种。

### 从 npm 安装（推荐）

运行以下命令，将 [dsh-xiaoai-session](https://www.npmjs.com/package/dsh-xiaoai-session) 的 `0.1.0` 版装入 DSH 的 `web` 配置。

```sh
dsh plugin --profile web add dsh-xiaoai-session@0.1.0
```

如果使用其他配置名，请将命令和后续路径中的 `web` 换成对应名称。安装后直接跳到[选择模型](#选择模型)。

<details>
<summary>通过 DSH 自定义索引安装（需要 Git）</summary>

1. 在 DSH 的「插件 → 实验性插件」里启用「自定义插件索引」，打开「发现 → 添加索引源」，填入下面的地址。
2. 找到“小爱音箱 · 语音问答”，核对来源是本仓库且版本指向具体提交，再确认安装。

```text
https://raw.githubusercontent.com/mM513084743/dsh-xiaoai-session/main/index.json
```

这是本项目维护的单插件索引。DSH 的[插件索引文档](https://deepseek-harness.github.io/deepseek-harness/guide/plugin-market)介绍了版本、来源和信任范围。

</details>

<details>
<summary>从源码打包安装（需要 Git 和 npm）</summary>

在本仓库根目录审阅代码，打包后用 DSH 安装。以下命令用于 0.1.0 版。

```sh
git clone https://github.com/mM513084743/dsh-xiaoai-session.git
cd dsh-xiaoai-session
npm pack --ignore-scripts
dsh plugin --profile web add "file:$PWD/dsh-xiaoai-session-0.1.0.tgz"
```

Windows PowerShell 请将最后一条换成下面两行。

```powershell
$package = (Resolve-Path -LiteralPath ./dsh-xiaoai-session-0.1.0.tgz).Path
dsh plugin --profile web add "file:$package"
```

插件没有运行时 npm 依赖、构建步骤或安装脚本。

</details>

### 选择模型

安装后重启对应的 DSH Web 配置，刷新会话列表。打开 **小爱音箱 · 语音问答**，在会话底部选择已登录的提供商和模型。首次安装不会自行使用全局默认模型。

### 先做一次文字测试

文字测试无需小米账号。以下命令在已安装的插件目录中运行。默认配置名是 `web`。若自定义了 `DSH_HOME` 或配置名，请替换相应路径。也可以在同版本的源码目录里运行命令行。

**Linux / macOS**

```sh
cd "${DSH_HOME:-$HOME/.dsh}/profiles/web/node_modules/dsh-xiaoai-session"
node cli.mjs status
node cli.mjs ask
```

**Windows PowerShell**

```powershell
$root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
Set-Location -LiteralPath (Join-Path $root 'profiles/web/node_modules/dsh-xiaoai-session')
node cli.mjs status
node cli.mjs ask
```

看到 `[ready]` 后，在 `问题 >` 后输入“月亮为什么有圆缺？”。这一步会向所选模型发送真实请求，可能计费。回答会显示在终端和 DSH 会话中，不会让音箱出声。

如需首选 WorkBuddy，可在**第一次启动插件前**为 DSH 进程设置 `DSH_XIAOAI_AUTO=workbuddy`。插件会等待约 10 秒，尝试从已知 WorkBuddy 提供商中选择可用模型。找不到时等你手动选择。以后以该会话的模型选择为准，不会在出错时改投其他提供商。DSH 自己的选择器可能同时更改新会话的默认模型。

## 连接音箱

音箱模式目前要求账号下恰好有一台在线 LX06，不支持多台同型号设备。仅在拥有或获准使用的设备与账号上操作。开启监听前，请让能被音箱听到的人了解下方的数据流向。若另一套桥接服务也在监听同一台音箱，请先停掉其中一套。

在上一步的目录中执行以下命令。

```sh
node cli.mjs login
node cli.mjs listen --dry-run --supplement
```

1. 用自己的小米账号扫描终端所示临时图片中的二维码，核对授权页面。请勿把二维码或凭据发给别人。登录结束后临时图片会被删除。
2. 在试运行期间唤醒小爱，等提示音后说“问管家，月亮为什么有圆缺？”。看到 `[eligible]` 表示会转发。若无前缀提问已被小爱回答，可能显示 `[native]`。
3. 按 Ctrl+C 结束试运行。从下表选一条命令在前台运行。关闭这个进程就会停止轮询。

| 命令 | 用途 |
| --- | --- |
| `node cli.mjs listen` | 只处理“问管家”“请问管家”“家庭管家”开头的问题 |
| `node cli.mjs listen --supplement` | 额外接收“为什么”“什么是”等无前缀知识问题，优先让原版小爱回答 |
| `node cli.mjs logout` | 停止监听后清除本地小米凭据和残留的临时二维码 |

## 隐私和限制

- **小米**负责识别和播报。启动 `listen` 才会轮询最新一条识别记录，正常间隔约 2.5 秒。即使在试运行或前缀模式下，最新记录也可能包含日常指令。不会主动录音或下载音频。登录时使用小米扫码流程，不要求输入密码。小米非公开接口可能变化，令牌失效后需要重新扫码。
- **本机**进行时间、设备、前缀、敏感词和已答判断。跳过启动前的记录，超过 15 秒不再发起新问答，播报前如有新指令、原文变化或记录已超过 30 秒会取消。规则只能减少误发，无法识别所有隐私信息。不要向音箱讲述秘密。
- **所选模型**会收到固定的语音回答提示和当前问题，可能按量收费。插件不附带历史记录、小米原版回答、账号凭据、家庭自动化配置或任务。使用 DSH 的模型接口，不向智能体投递语音指令，不为此次请求提供工具。提供商插件自身的数据处理请查阅其说明。
- **DSH**保存成功的问答。会话便于回看和选模型，每个语音问题独立推理。若小爱在模型响应后才补上原版答案，DSH 可能已有一轮记录，音箱会跳过二次播报。手动在 DSH 输入的普通会话消息由 DSH 按其自身权限处理。
- **本地文件**默认放在 `~/.dsh-xiaoai`。其中 `speaker.json` 保存小米用户标识、服务令牌和设备标识，`session.json` 绑定 DSH 会话，`endpoint.json` 保存临时本机通信凭据。文件未额外加密，请保护系统账号、目录权限和备份。不要提交这些文件或把目录放进共享盘。终端状态提示不会打印识别原文或凭据。
- **同机通信**使用 Unix 域套接字或 Windows 命名管道，插件不开 TCP 端口。每个目录只应配一个 Web 配置和一个监听进程。要改位置，请在 DSH 和命令行两边设置相同的 `DSH_XIAOAI_DIR` 绝对路径。Unix 使用本人所有的真实目录和 `0700` 权限，Windows 使用当前用户专属目录。

## 常见问题

| 提示 | 处理 |
| --- | --- |
| `[not-connected]` | 检查 DSH Web 是否已启用插件，两个进程是否同一系统账号、同一状态目录。容器内的 DSH 请在同一容器内运行命令行 |
| `[select]` | 在专用会话里显式选一次模型。仅配置全局默认值不会转发语音 |
| `[provider]`、`[account]`、`[limit]` | 在 DSH 检查模型、登录和额度。插件不会自动换线路 |
| `[native]` | 已识别到小爱的答复，跳过额外播报 |
| `[late]`、`[clock]` 或一直没反应 | 核对系统时间、设备是否亮灯、小米端的语音记录是否及时更新 |
| `[archived]` | 在 DSH 恢复原会话。切勿把绑定文件改成其他会话编号 |
| `[login-needed]`、`[speaker-changed]` | 停止监听，核对小米账号及唯一一台 LX06 后重新登录 |

### 卸载

先停止监听并执行 `node cli.mjs logout`，然后在 DSH 中卸载插件，或执行 `dsh plugin --profile web remove dsh-xiaoai-session`。重启 DSH 后按需清理状态目录。在小米账号中管理授权，在 DSH 中另行管理会话记录。清除本地凭据不会删除这两处的数据。

### 验证

在源码目录执行 `npm test`。普通测试使用合成的识别记录、扫码流程和模型输出，不访问真实账号。可选的 DSH 宿主测试会在没有 SDK 时标为跳过。下面的示例只把测试依赖装到临时目录。

```sh
sdk="$(mktemp -d)"
v=0.4.0-rc.2
npm install --prefix "$sdk" --ignore-scripts --no-save --no-package-lock \
  "@deepseek-ai/dsh@$v" "@deepseek-ai/dsh-session-persistence-jsonl@$v"
DSH_TEST_ROOT="$sdk" npm test
```

测试覆盖 DSH `0.3.0-rc.5` 与 `0.4.0-rc.2` 的会话创建、模型切换、重启恢复和本地通信。Web 安装测试使用隔离的 Linux 配置。小米交互通过模拟接口测试，不能保证所有固件或账号地区可用。

## English

**XiaoAI Session** connects one stock Xiaomi XiaoAI Pro (LX06) to a dedicated DeepSeek Harness Web session.

### Install from npm

With Node.js 24+ and pnpm installed, run this command on the DSH host as the same OS user that runs DSH. It installs [dsh-xiaoai-session](https://www.npmjs.com/package/dsh-xiaoai-session) into the `web` profile. Replace `web` if you use a different profile.

```sh
dsh plugin --profile web add dsh-xiaoai-session@0.1.0
```

Alternatively, use the [project index](https://raw.githubusercontent.com/mM513084743/dsh-xiaoai-session/main/index.json) in DSH Discover or build a local tarball with `npm pack --ignore-scripts`. Choose one installation method.

Restart DSH Web, refresh the session list and select a provider and model in **小爱音箱 · 语音问答**. In the [installed plugin directory](#先做一次文字测试), run `node cli.mjs status` and then `node cli.mjs ask`. The text test calls the selected provider and may incur charges. Each request uses the current question only. Successful exchanges appear in DSH history.

Pair with `node cli.mjs login`, test with `node cli.mjs listen --dry-run`, then run `node cli.mjs listen` and say “问管家，月亮为什么有圆缺？” after waking the speaker. Mandarin is the supported voice language. No firmware change is required.

The optional `--supplement` mode checks native answers before sending some unprefixed questions and again before speech. It cannot prevent all duplicates. Listening polls Xiaomi for the latest transcript, including unrelated instructions. Local filters are imperfect. Xiaomi receives the text for speech synthesis. Keep the unencrypted state directory `~/.dsh-xiaoai` private. Stop with Ctrl+C and use `node cli.mjs logout` to remove the local speaker login.

This independent community project is unaffiliated with Xiaomi, DeepSeek or WorkBuddy. Licensed under [MIT](./LICENSE).
