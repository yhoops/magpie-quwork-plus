# QuWork Plus 维护契约

本文面向维护者，描述本项目的接口与行为边界。产品介绍见 [README](./README.md)。

## 项目标识与数据

- 包名 `magpie-quwork-plus`，provider ID 为 `quwork-plus`，工作台默认端口为 4492。
- 宿主目录由 `input.directory` 提供。无目录时不向当前目录写入账号或缓存。
- 仅操作 `plugin-auth.json` 中 `quwork-plus` 或 `quwork-plus#` 开头的账号，保留其他供应商记录。
- 自有文件统一使用 `quwork-plus-` 前缀，不自动迁移其他插件的数据。
- 模型 token 与平台 token 分离，续期只更新平台 token。
- 邀请绑定必须由用户明确触发，加载页面和登录均不得自动绑定。

## 插件入口

`plugin.mjs` 仅导出 `QuWorkPlusPlugin` 与 `QuWorkPlusWorkspace`。

- `config` 原地修改宿主传入对象，仅更新本项目 provider。
- `auth.methods` 必须为数组，提供短信、浏览器、模型凭据、双凭据和批量导入五种方式。
- `loader`、`usage`、`checkin` 的首参为 `getAuth`。
- 保留宿主导入入口、选项与图标。选项键使用小写，按当前设置读取。
- 工作台入口调用 `console/server.mjs` 的 `startWorkspace`。

## 核心运行时

`core/runtime.mjs` 提供 `makeRuntime(options)` 和项目常量。网络、时钟、本机凭据读取及外部浏览器打开行为均可注入。

| 成员 | 约定 |
| --- | --- |
| `store.list()` | 归一账号字段，仅返回本项目账号 |
| `store.put(input)` | 按账号标识或模型 token 去重，空字段不覆盖已有有效字段 |
| `store.remove(keys)` | 返回删除数量；持久化失败不得报告成功 |
| `store.read/write` | 读取失败返回指定回退值；采用原子写入，返回写入结果 |
| `store.updateToken` | 保持模型 token 不变，返回平台 token 的持久化结果 |
| `importAccounts` | 支持对象、数组、版本容器、NDJSON 和 JSON 字符串，最多 100 个成功项；只解析，不写盘 |
| `platform` | 统一返回 `ok/data/message/status`，保留业务错误码，错误信息不泄露凭据 |
| `models` | 命中缓存时不请求平台；未命中时同目录与网关并发单飞；失败返回带回退标记的静态目录 |
| `refreshModels` | 用户显式刷新，成功后才更新目录缓存 |
| `usage` | 实时读取积分，使用余额字段，不伪造已用额度或总额 |
| `refresh` | 半程续期、60 秒节流，失败不阻塞对话 |
| `loader` | 保留多模态内容、工具参数、请求信号与透传模式，不自动重试模型响应 |
| `checkin` | 返回签到结果、积分、连续天数和说明 |

平台请求支持 JSON、表单与原始 JSON 文本。大整数订单必须通过十进制文本校验后提交，不经浮点数转换。目录归一保持首条重复记录优先。

浏览器登录仅在用户显式选择后读取本机凭据，支持取消与超时；不要在模块导入或插件构造阶段扫描账号。设备标识按需计算，不主动增加硬件探测。

## 工作台服务

`createWorkspace(options)` 创建 HTTP 服务但不自动监听。`startWorkspace(input, options)` 返回 `ok/port/close/reason`，仅监听 `127.0.0.1`。

在 Magpie 中，`QuWorkPlusWorkspace` 使用宿主的 `port` 选项（默认 4492），不读取工作台保存的端口。占用时返回失败并记录端口号，不改用后续端口。托管模式的状态和设置响应包含 `portManaged: true`，其中 `settings.port` 是实际端口；保存其他设置不会覆盖独立模式的端口。独立启动仍可使用临时端口，或在配置端口占用时依次尝试后续两个端口。

| 接口 | 用途 |
| --- | --- |
| `GET /api/state` | 账号摘要、本地缓存、设置与服务地址，不返回完整 token，不请求平台 |
| `GET/POST /api/settings` | 读取或更新端口、自动刷新、并发数与历史页数白名单 |
| `POST /api/accounts/import` | 解析并逐项保存，返回成功数量与错误 |
| `POST /api/accounts/delete` | 删除指定的本项目账号并清理相应缓存 |
| `POST /api/execute` | 积分、模型刷新、邀请、绑定、签到、月度权益与订单兑换 |
| `POST /api/history` | 创建邀请历史任务，按账号有界并发，账号内顺序翻页 |
| `GET /api/tasks/:id` | 任务进度与累计逐账号结果；带 `?since=<已收到的完成数>` 时仅返回之后完成的结果及其原始账号位置，失败也计入完成数量 |
| `POST /api/wechat/start` | 创建与账号关联的随机授权 state |
| `POST /api/wechat/finish` | 校验回调来源、state、有效期和账号，再完成绑定 |

`execute` 的 `keys` 省略代表全部，空数组代表无选择，未知 key 不得扩大操作范围。任务数量与授权 state 有界保留；微信 state 为一次性，十分钟有效。

写请求要求 `application/json`，请求体上限 1 MiB。拒绝不可信网页来源；允许宿主空来源、本机来源和明确配置的来源。静态资源使用白名单，静态白名单包含 `workspace.html`、`workspace.js`、`workspace.css`、`account-status.mjs` 和 `csv.mjs`；未知 API 返回 404，HEAD 不发送响应体。

## 工作台界面

- 使用钴蓝与冷灰色、Plus 标识、左侧导航和表格主区；跟随系统深浅色。
- 账号、邀请、权益和设置四页；支持搜索、排序、账号选择、导入、删除确认和微信绑定。
- 所有外部数据通过安全文本方式渲染，不使用 HTML 注入。
- 操作期间提供忙碌反馈，错误可见，结束后恢复按钮状态。
- 初始只读取本地状态与设置；自动刷新需明确启用，打开后仅执行一次。
- 邀请历史轮询仅在用户发起任务后运行，可中止，不进行后台定时刷新。
- 入口通过宿主桥接获取服务地址或端口，有界等待，保留手动链接和导航回退；不在沙箱内探测网络。

## 验证与发行

测试使用临时目录与网络夹具，不连接真实平台，不读取真实账号。不启动、停止或修改正在运行的 Magpie，不修改已安装插件。

维护和验收工具位于 `tools/`；源码体量审计读取已记录的基线汇总，不能通过删除功能或压缩格式改变验收结果。发行白名单排除测试、开发工具、本机账号、缓存与临时产物。
