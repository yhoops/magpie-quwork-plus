# 维护 QuWork Plus

这是独立的 `magpie-quwork-plus`，provider ID 是 `quwork-plus`，默认面板端口4492。

## 工作范围

- `plugin.mjs` 是宿主插件入口。
- `core/` 管理账号、平台协议、认证、模型和请求代理。
- `console/` 是独立工作台与本地HTTP服务。
- `tests/` 是本项目的行为测试，运行 `npm test`。
- `tools/` 提供离线预览、发行包检查和源码体量审计。
- `tools/size-baseline.json` 保存体量审计使用的固定基线汇总；不得修改基线以制造达标结果。

## 必须保持的行为

- 只操作 `plugin-auth.json` 中 `quwork-plus` 和 `quwork-plus#` 账号。
- 插件自有配置文件使用 `quwork-plus-` 前缀。不要自动迁移或覆盖其他插件数据。
- 模型token与平台token分离。续期不改变模型token，usage读取积分不伪造余额。
- 目录缓存由用户刷新。缓存命中与默认打开面板时都不能向平台发请求。
- 邀请绑定必须由用户明确触发，加载页面和登录均不能自动绑定。
- 平台调用都可注入fetch，测试不能访问真实QuWork或读取本机真实账号。
- `auth.methods` 必须是数组。`config` 原地修改宿主传入对象。
- 不启动、停止或修改正在运行的Magpie，不直接修改已安装插件。

## 验证

```powershell
npm test
```

```powershell
npm run preview
```

```powershell
npm run audit:size
```

```powershell
npm run verify:package
```

体量审计同时报告生产源码字节、物理行、非空行与去注释物理行。测试、工具和文档在两边都不计入生产源码。不要靠删除功能、注释或压缩格式满足减少50%的目标。
