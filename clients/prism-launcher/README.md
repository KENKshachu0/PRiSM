# PRiSM Launcher (Rust)

Windows 机台无界面原生主机节点客户端（Rust 单文件 EXE，复用了 `hinata-io` 的 WebSocket 鉴权、重连退避、防重放缓存与日志风格）。本地只保存连接地址与独立节点令牌，所有程序列表与默认启动项由 PRiSM 服务端集中配置并在上线时通过 `node.setConfig` 下发。

## 部署步骤

1. 在 PRiSM 后台创建一个 `kind = "launcher"` 的店铺节点（`POST /api/v1/merchant/nodes`），获取一次性令牌和 `wss://域名/node/ws` 地址。
2. 在机台的游戏账号下，将 `launcher.example.json` 复制为与 `prism-launcher.exe` 同目录的 `launcher.json`，填入 `url` 和 `token`。如需将远程文件管理与 PowerShell 工作目录限制在本地特定目录树内，可添加可选字段 `"allowed_roots": ["D:\\Games"]`（服务端下发的 `allowedRoots` 只能进一步收窄、无法放宽本地 `allowed_roots`）。
3. 将 `prism-launcher.exe` 的快捷方式放入该账号的 `shell:startup` 文件夹，配合 Windows 自动登录即可开机无窗口后台运行。游戏与 Launcher 运行在同一权限级别，按键和文本发往当前焦点窗口。
4. 在对应机台资源上绑定该 Launcher 节点（`host` 能力），即可进行程序配置和远端控制；无需机台事先配置 `hinata_io`。

## 远端配置与控制 API

管理员或具有设备管理权限的店长、经理使用商户登录态调用（均经 `DeviceBus` 写入审计日志）：

- `GET /api/v1/merchant/machines/{机台ID}/host`：返回绑定状态、Launcher 在线状态、当前运行程序名、版本号和已保存配置（含可选 `allowedRoots`、`updateSource`）。
- `PUT /api/v1/merchant/machines/{机台ID}/host/config`：保存 `{ nodeId, defaultProgram, programs, allowedRoots, updateSource }`，Launcher 在线时立即推送 `node.setConfig`。
- `POST /api/v1/merchant/machines/{机台ID}/host/commands`：同步下发指令并等待结果：
  - 检查并下载更新：`{"action":"update.check"}`
  - 手动安装更新（通过直链或机台本地 EXE 路径）：`{"action":"update.apply","url":"https://.../prism-launcher.exe","sha256":"...","force":false}` 或 `{"action":"update.apply","path":"D:\\Games\\prism-launcher.exe","force":false}`
  - 切换游戏：`{"action":"switch","name":"music"}`
  - 模拟按键：`{"action":"key","key":32,"count":1}`
  - 输入中文/文本：`{"action":"text","text":"玩家一号"}`
  - 全屏/多屏截图：`{"action":"screenshot","monitor":0}`（进程启用 Per-Monitor DPI Awareness V2 与 `CAPTUREBLT`，避免高分屏缩放截不全；省略 `monitor` 截取全部虚拟桌面，传 `0..15` 截取指定显示器，返回 `{ mime: "image/jpeg", data: "<base64>", width, height, monitor, monitors }`）
  - 正常重启/关机：`{"action":"reboot"}` / `{"action":"shutdown"}`
  - 文件管理（单文件读写上限 512 KiB，拒绝相对路径、UNC/设备路径、`..` 跳转、符号链接越界与删除根目录）：
    - 列出目录：`{"action":"fs.list","path":"D:\\Games"}`
    - 读取文件：`{"action":"fs.read","path":"D:\\Games\\cfg.ini","encoding":"utf8"}`（支持 `"utf8"` / `"base64"`）
    - 原子写入：`{"action":"fs.write","path":"D:\\Games\\cfg.ini","content":"...","encoding":"utf8","createDirs":false}`
    - 创建目录：`{"action":"fs.mkdir","path":"D:\\Games\\logs","recursive":true}`
    - 重命名/移动：`{"action":"fs.rename","from":"D:\\Games\\a.txt","to":"D:\\Games\\b.txt","overwrite":false}`
    - 复制文件/目录：`{"action":"fs.copy","from":"D:\\Games\\a.txt","to":"D:\\Games\\b.txt","overwrite":false}`（先复制至临时路径再原子/备份替换，保留源文件与目录，跳过符号链接并严格校验 `allowed_roots`）
    - 删除文件/目录：`{"action":"fs.delete","path":"D:\\Games\\old.txt","recursive":false}`
  - 执行 PowerShell：`{"action":"powershell","script":"Get-Date","cwd":"D:\\Games","timeoutMs":15000,"shell":"powershell"}`（`timeoutMs` 支持 `1000..120000`，`shell` 支持 `"powershell"` / `"pwsh"`，返回 `{ stdout, stderr, exitCode, timedOut, durationMs }`；省略 `cwd` 时同样经安全路径校验器解析，超时自动终止整个 Windows Job Object 进程树）
  - 远程下载（支持 QQ 闪传分享链接/文案与普通 HTTPS 直链；目标目录受 `allowed_roots` 严格约束，流式落盘 + SHA-1 校验 + 原子替换）：
    - 解析文件列表与同名冲突：`{"action":"download.inspect","source":"https://qfile.qq.com/q/...","destDir":"D:\\Games"}`
    - 启动异步下载任务：`{"action":"download.start","source":"...","destDir":"D:\\Games","conflict":"skip","fileIds":["..."]}`（`conflict` 支持 `"skip"` / `"overwrite"`；HTTPS 直链可传 `filename` 自定义文件名）
    - 查询下载进度：`GET /api/v1/merchant/machines/{机台ID}/host/download`（或 `{"action":"download.status"}`）
    - 提交人机滑块凭证：`{"action":"download.captcha","taskId":"...","ticket":"...","randstr":"..."}`（当 QQ 闪传触发 `170019016` 风控时，任务暂停为 `captcha_required` 等待商户后台完成滑块验证）
    - 取消下载：`{"action":"download.cancel","taskId":"..."}`
    - 终态主动上报：下载完成、下载失败或首次触发滑块验证时，Launcher 经 WebSocket 主动上报 `event.download`（离线时缓存至多 16 条，重连后补发）；游戏崩溃自动拉起时同样主动上报 `event.gameRestarted`，平台自动记录到操作历史并支持 Bot 播报订阅。
  - 压缩包与容器解包（纯 Rust 内置，无需外置 `7z.exe` 或管理员权限，支持 `.opt` / `.app`（内置 0BSD `fsdecrypt`，含增量 `.app` VHD 链自动合并与同目录/启动器目录 `{GAME_ID}.bin` 外置密钥）、`.zip`、`.7z`，目标与每个解压条目严格受 `allowed_roots` 路径沙箱约束，防 Zip-Slip 与符号链接越界）：
    - 启动异步解包：`{"action":"archive.extract","path":"D:\\Games\\pack.opt","destDir":"D:\\Games\\pack","conflict":"skip","password":"","smart":false,"autoPlace":false}`（`conflict` 支持 `"skip"` / `"overwrite"`；`.zip`/`.7z` 支持可选 `password`；`smart: true` 开启智能解包：先解压至同父目录临时文件夹 `.prism-smart-unpack-<taskId>`，递归扫描全部子文件夹中直接包含 `DataConfig.xml` 或 `data.conf`（不区分大小写）的游戏数据包文件夹。`autoPlace: true` 时自动按冲突策略移入 `destDir` 并清理临时目录；`autoPlace: false` 时暂停在 `awaiting_confirm` 状态并返回识别到的 `packages` 列表等待商户确认）
    - 确认放置智能解包：`{"action":"archive.smartApply","taskId":"...","placements":[{"packageId":"pkg_0","destDir":"D:\\Games\\maimai\\option","folderName":"A001"}],"conflict":"skip","cleanup":true}`（将选中的数据包目录移入对应游戏的数据包目录，跨盘自动回退复制并清理，完成后清理临时目录）
    - 放弃智能解包：`{"action":"archive.smartDiscard","taskId":"..."}`（取消待确认任务并删除临时目录）
    - 查询解包进度：`GET /api/v1/merchant/machines/{机台ID}/host/archive`（或 `{"action":"archive.status"}`）
    - 取消解包：`{"action":"archive.cancel","taskId":"..."}`（对 `awaiting_confirm` 状态同样会清理临时目录）
    - 终态主动上报：解包完成或失败时主动上报 `event.archive`，持久化至操作历史并支持 Bot 播报订阅。

## 运行特性

- **原生单文件 EXE**：`windows_subsystem = "windows"`，无黑框、无运行时依赖。
- **离线缓存与安全切换**：首次连线拿到 `node.setConfig` 后启动默认程序并缓存至 `%LOCALAPPDATA%\PRiSM Launcher`，后续开机可离线冷启动；切换或停止游戏时先将前台焦点从待结束的旧游戏或任务栏移交桌面，再终止旧 Job 等待进程树退出；恢复新游戏前清理任务栏焦点、授予前台切换权限并在后台激活新游戏主窗口，避免 Windows 任务栏弹出或开始菜单残留键盘焦点框。
- **路径隔离与进程树控制**：所有文件操作与 PowerShell `cwd` 均做规范化及符号链接逃逸校验，本地 `allowed_roots` 优先级高于远端下发配置；PowerShell 通过 `-EncodedCommand` 与受限管道在独立 Windows Job Object 中运行，单流输出上限 64 KiB，超时自动清理整棵子进程树。
- **非阻塞命令执行**：按键、截屏、切游戏、文件操作与 PowerShell 均在后台阻塞线程池执行，不会阻塞 WebSocket 60 秒心跳；入站帧上限提升至 1 MiB 以安全承载 512 KiB 文件上传。
- **令牌失效保护**：收到 `401/403` 停止重连并保持进程存活，避免关闭 Job Object 误杀正在运行的游戏。
- **持久化日志与远程取回（0.3.9）**：日志写入 `%LOCALAPPDATA%\PRiSM Launcher\launcher.log`，逐行落盘，单文件满 512 KiB 轮转为 `launcher.log.1` / `.2`，重启与崩溃后保留。每次启动写一行 `===== PRiSM Launcher vX.Y.Z 启动 (pid N) =====` 分隔各次运行；任何线程 panic 都会先记一行 `PANIC 线程 … 于 文件:行:列: 消息` 再继续展开（GUI 子系统进程没有 stderr，此前崩溃不留痕迹）。主机命令 `{"action":"log.read"}`（`host.log.read`，设备管理权限与操作审计，日志正文不进审计）返回 `{path, content, size, truncated}`：`content` 是跨轮转文件拼接后最新的至多 512 KiB 文本（旧行在前，截断时丢弃开头不完整的一行），`size` 为全部日志字节数。机台操作页「任务中心」的「下载日志」按钮调用它并保存为 `.log` 文件，节点重新上线后即可取回上次运行（含崩溃前）的日志。
- **解包器故障隔离（0.3.9）**：release 构建保留栈展开（不再 `panic = "abort"`），解包线程用 `catch_unwind` 兜底：第三方容器解析库在损坏或罕见布局的文件上 panic 时，任务以「解包器内部错误」失败并上报 `event.archive`，Launcher 进程、节点连接与游戏守护不受影响。

## 编译与测试

在本目录执行：

```bash
cargo test
cargo build --release
```

产物位于 `target/release/prism-launcher.exe`。`.opt` 的 exFAT 解析库 `exfat-fs` 以源码形式放在 `vendor/exfat-fs`（MIT，基于 jujuforce 分支 `dc50d05`），并带一处本地修复：目录项恰好填满最后一个簇、没有目录结束标记时，按簇链结尾结束目录，不再越界 panic（`SDDT_A032` / `SDDT_A033` 即此布局）。设置 `PRISM_FSDECRYPT_FIXTURES=<目录>` 后 `cargo test` 会实际解包该目录下的 `.opt` / `.app` 作回归。完整节点通信协议见 [`docs/nodes-protocol.md`](../../docs/nodes-protocol.md)。

## 无感自动更新与手动/离线更新

默认启动后检查更新，每 6 小时复查；店家机台操作页的「检查更新」与「更新管理」也可主动检查、切换更新源或手动推送安装。检查失败展示错误，后台失败只记日志，不影响游戏或连接。旧版 Launcher 不支持新更新接口与指令，须先手动部署或覆盖一次新版。

### 更新源与平台中转

- **默认平台中转（推荐，无需直连 GitHub）**：未设置本地 `update_url` 时，Launcher 默认从 `launcher.json` 的 `url` 推导出同源平台端点：
  - `GET /node/launcher/update.json`（带节点 `Bearer token` 鉴权）：服务端代拉 GitHub Release `launcher-updates/launcher-update.json`，并将清单内 `url` 改写为 `/node/launcher/download/<version>/prism-launcher.exe`。
  - `GET /node/launcher/download/<version>/prism-launcher.exe`（带节点 `Bearer token` 鉴权）：流式代理 GitHub Release EXE 资产，支持 Cloudflare Cache API 缓存及 `Range` / `If-Range` 断点续传。国内自建服务端可通过环境变量 `LAUNCHER_UPDATE_MIRROR_PREFIX` 为上游追加镜像前缀，`LAUNCHER_UPDATE_REPO` 可覆写上游仓库（默认 `nerimoe/PRiSM`）。
- **后台动态切换更新源（`updateSource`）**：可在资源编辑页或主机控制台「更新管理」配置并经 `node.setConfig` 实时下发：
  - `platform`（默认）：走 PRiSM 平台 `/node/launcher/*` 中转；
  - `github`：直连 GitHub Releases；
  - `mirror`：为 GitHub Release 清单与资产自动拼接自定义 HTTPS 镜像前缀（覆盖 `github.com` / `objects.githubusercontent.com` / `release-assets.githubusercontent.com`）；
  - `custom`：自定义 HTTPS 清单 JSON 地址（支持相对资产路径）。
- **本地覆写**：`launcher.json` 可配置 `auto_update: false` 关闭定期检查（仍允许店家主动检查），`update_url` 指定 HTTPS（或本机回环 HTTP）清单地址（优先级高于远端 `updateSource`），`update_public_key` 可选覆盖 64 位十六进制 Ed25519 验签公钥。Bearer 节点令牌仅在与 `launcher.json` `url` 同源时附带，绝不泄露给第三方或镜像源。

### 抗断流下载、签名与防砖自检

- **共用抗断流与断点续传引擎**：Launcher 更新器与远程下载（HTTPS 直链与 QQ 闪传）共用底层 `http_download` 抗断流下载引擎。连接失败、请求超时、可重试状态码（`408` / `429` / `5xx`）、读取中断以及未达到声明长度的提前 EOF 均会自动按 `1s` / `2s` / `4s` 指数退避重试，其余 `4xx` 快速失败；连续无净进展（`< 64 KiB`）最多重试 3 次，单次尝试净推进达到 `64 KiB` 则重置连续失败计数（更新清单总尝试上限 `4` 次、更新 EXE 总尝试上限 `8` 次，更新采用 `15s` 连接超时 + `30s` 单块超时，单文件上限 `64 MiB`）。具备强 `ETag` 或端到端校验和时自动发送 `Range` / `If-Range` 断点续传，严格校验 `206 Content-Range` 偏移/总长/`ETag`（拒绝错位拼接并安全重置），正确处理 `416` 完成或回退重下，回退 `200 OK` 时清空临时缓冲并刷新 `ETag`。
- **完整校验与 `--self-check` 防砖**：清单包含 `version`（稳定 SemVer）、`url`、`sha256`（64 位十六进制）、`target`（必须匹配运行架构，当前为 `x86_64-pc-windows-msvc`）以及可选 Ed25519 `signature`（对 `prism-launcher-update-v1\n<version>\n<target>\n<sha256>` 签名，128 位十六进制或 Base64）。当构建嵌入 `PRISM_LAUNCHER_UPDATE_PUBKEY` 或 `launcher.json` 配有 `update_public_key` 时，自动更新强制要求签名通过。校验 SHA-256 与 PE 机器头后，更新器先写入 `.exe.tmp` 并无窗口试跑 `--self-check`（`5s` 超时），确认退出码为 0 且输出有效 JSON（`app === "prism-launcher"`、`version`、`target` 一致）后才允许替换主程序。
- **Kiosk / 应用白名单下的自检（0.3.10）**：自检默认在临时文件 `prism-launcher.exe.tmp`（离线兜底为 `.exe.new`）上运行。AppLocker、软件限制策略或 WDAC 只放行 Launcher 自身路径时，Windows 会以 `os error 1260`（或 `4551`）拒绝启动临时文件；此时 Launcher 改为先把新版换到 `prism-launcher.exe`、旧版留在 `.exe.old`，在正式路径执行 `--self-check` 并完成版本、架构与签名核对，任何一步不通过都把旧版换回、新版退回临时路径后按失败处理。策略若按文件哈希或发布者放行，新版在正式路径同样会被拦截：更新回滚并报「需先将新版加入白名单」，旧版继续运行。0.3.9 及更早版本没有这条回退，在此类机台上无法自更新，需手动覆盖一次 `prism-launcher.exe`。
- **在线热替换**：验证通过后将运行中的 EXE 重命名为 `.exe.old`（若同一进程周期内已有 `.exe.old` 被占用则自动使用带序号的临时备份），再将临时文件改名为原路径；替换失败自动回滚。当前进程继续运行，下次开机或重启才加载新版，不主动结束游戏、不修改令牌/配置。目录必须允许当前账号写入；备份会在下次启动清理。

### 后台手动更新与 `.exe.new` 离线兜底

- **后台手动安装（`update.apply`）**：店家可在「更新管理」、文件管理（右键/更多操作 →「安装为启动器更新」）或远程下载已完成 `.exe` 旁直接发起安装，支持：
  - **机台本地 EXE 路径**（受 `allowed_roots` 校验）；
  - **HTTPS 直链**（支持抗断流续传下载）；
  - 可选填写 `sha256`、`signature` 与 `force`（允许覆盖同版本或降级）。同样执行 PE 头、`--self-check` 防砖自检和在线热替换，写入后下次启动生效。
- **离线 `prism-launcher.exe.new` 启动自替换**：彻底断网或现场 U 盘救援时，可直接将新 EXE 命名为 `prism-launcher.exe.new`（若配有对应公钥，也可同时放置文本签名文件 `prism-launcher.exe.new.sig`）放到 `prism-launcher.exe` 同目录。下次 Launcher 启动获取单实例锁后会自动对其执行 PE 架构校验、`--self-check`（及 `.exe.new.sig` 验签，若存在）：
  - 若校验失败，将其隔离改名为 `prism-launcher.exe.new.invalid` 并继续使用旧版启动，防止机台变砖；
  - 若校验通过，替换为 `prism-launcher.exe`、释放单实例锁后立即拉起新版进程（带 `PRISM_STAGED_UPDATE_HANDOFF=1` 防递归标记与短时锁重试）并退出旧进程，无需二次重启。

### 发布与签名

修改 `Cargo.toml` 的版本并同步 `Cargo.lock`，推送 main 即可，无需手动创建 tag。`.github/workflows/launcher-release.yml` 在 Launcher / 工作流改动的 PR 和 main 推送时执行 Windows 测试与 x64 构建、运行 `staging/prism-launcher.exe --self-check` 冒烟校验并上传 Actions artifact。若仓库配置了 `LAUNCHER_UPDATE_SIGNING_KEY` Secret（64 位十六进制 Ed25519 私钥种子或 PEM 私钥），工作流会自动派生公钥写入编译期 `PRISM_LAUNCHER_UPDATE_PUBKEY` 并在 `launcher-update.json` 中生成 `signature`；未配置时则以兼容模式构建无签名发布包。main 上若 `launcher-v<版本>` Release 尚不存在，自动创建该 tag 和本仓库 Release，附带 `prism-launcher.exe` 与 `launcher-update.json`；固定预发布 Release `launcher-updates` 同步更新稳定清单，不抢占 PRiSM 主产品的 latest。

## 游戏退出自动拉起

Launcher 每秒检查一次最后成功启动的游戏进程树，整棵树退出后约 2 秒重新启动同一程序；连续退出或启动失败按 4、8、16、32、60 秒退避，持续稳定运行 60 秒后恢复初始延迟。监控独立于平台连接，断网或令牌失效仍工作；没有启动过游戏时不会凭空启动。主动切游戏与监控共用锁，只守护切换成功后的程序；配置移除该程序时暂停拉起，不会改为启动默认程序。

判断依据为 Windows Job Object 的全部活动进程，而不是 BAT/CMD 包装进程：包装脚本退出、子游戏仍运行时不会重复启动。正常关闭或崩溃导致整棵树退出都会重新拉起；不检测卡死，也不会在仍有残留子进程时强制重启。需要维护退出游戏时应先退出 Launcher。新版守护逻辑随 Launcher 下次启动生效。

## 任务中心与维护模式（0.3.4）

店家操作页新增「任务中心」，统一展示下载、解包与 Launcher 自动/手动更新检查。任务继续在机台执行，关闭页面不影响任务；再次打开从节点读取最新状态、进度、下载速度、预计剩余时间与错误。节点内存保留最近 30 项任务，Launcher 重启后历史清空，不保存下载链接、验证码或解包密码到任务历史文件。失败/取消任务支持重试（重新校验当前允许目录），下载和解包各最多一个工作线程，取消释放文件后才允许重试；QQ 验证码仍在远程下载页处理。更新下载不提供取消。

远程下载（HTTPS 直链与 QQ 闪传）与更新器共用同一套抗断流续传引擎（`60s` 单块读取超时）：首包建连失败、流中断或提前 EOF 均按 `1s` / `2s` / `4s` 指数退避自动重连；连续无净进展（`< 64 KiB`）最多重试 3 次，有持续推进时单文件最多支持 `16` 次尝试/断点续传。有强 `ETag` 或完整 SHA-1 校验时尝试 HTTP `Range` / `If-Range` 断点续传，服务器不支持 `Range` 或没有可信校验条件时安全重置临时文件重新下载；拒绝续传偏移/`ETag` 不匹配的 `206` 响应，并正确处理 `416` 边界。取消信号覆盖退避等待、请求建连与分块读取全链路，主动取消会清理部分下载，点击重试重新开始；不支持跨 Launcher 重启续传。已完成文件按原有跳过/覆盖策略处理。

「进入维护」只暂停默认自动启动和崩溃拉起，当前游戏继续运行，远程文件/下载/解包/手动切游戏仍可用。状态按节点连接缓存单独保存；重启 Launcher、断网和平台配置推送不会解除维护。状态文件不可读或损坏时默认保持维护。点击「结束维护」恢复原游戏守护；若本次启动尚未启动游戏，则启动当前配置默认程序。它不改变平台资源启用状态或计费规则。

任务中心按实际面板宽度自适应：内容区宽度至少 680px 时双栏，窄面板/手机单栏。已结束任务提供「删除记录」（`tasks.remove {taskId}` / `host.tasks.remove`，设备管理权限与操作审计）；只清除节点内的记录及重试参数，保留下载/解包文件。进行中任务必须先取消并等待后台线程退出。删除后轮询不恢复已移除记录。

维护状态行在有游戏运行时提供「停止当前游戏」。命令 `stop` / `host.stop` 经设备管理权限和审计，节点再次校验已进入维护后，终止 Launcher 管理的整棵游戏 Job 进程树并等待退出（最多 5 秒），不会影响其它程序。维护期间保持停止；可手动启动测试，结束维护后恢复最后成功启动的游戏守护。没有游戏时重复停止安全返回成功。状态轮询返回当前 `program`，停止后立即刷新顶栏。

Launcher 心跳增加可选布尔字段 `maintenance`，启动/重连及维护操作完成后立即上报，之后随 60 秒心跳同步。平台记录独立状态变化事件 `host.maintenance.changed`（payload.to 为开关值），与操作请求/结果审计分开；D1 按资源状态去重，相同状态、重连与平台休眠恢复不重复发事件。首次正常状态只建基线，首次发现维护开启会记事件。旧 Launcher / 非 Launcher 节点不更新维护状态。Bot「主机与硬件」新增「机台进入维护」「机台结束维护」两项（默认未开启，可分别配置播报组及自定义模板）；这两项与后端系统维护公告不同。
