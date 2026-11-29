# 兼容代码清理（2026-11-29）

已确认没有仓库外调用；本次按仓内消费者清理，删除历史路由存在性测试，增加已退役入口返回 404 的回归检查。

## 已删除

- 公告注册表的 `AnnouncementTopic`、`announcementTopics`、`AnnouncementEntry.topic` 和全局 `announcementSamples`。事件分类直接使用标签，预览只读取参数声明。
- Web API 中无调用的 `publicResource`、`startResourceSession`、`bootstrap`、`loginMachine`（包括双参数重载）、`renamePasskey`、`loginEvents` 包装器及其不再被引用的 DTO。
- `initializeSqliteSchema` 别名；迁移 CLI、脚本、测试和部署文档统一使用 `initializeLocalDatabase`。
- `packages/server/src/legacy/` 全目录：单店根 API、自动租户回退、弃用响应头、RPC 转发，以及旧员工账号/API-token 管理路由。
- `/api/*` 到 `/api/v1/*` 的兼容转发，以及只服务该转发的 `unwrapLegacyResponse`。
- `staff-compat.ts`：旧定价扩展、时间轴、设备动作/指令/状态/连接入口。
- 旧 integration 的 checkout override、device-actions 和 devices/states 别名。
- 店铺设置请求中已忽略的 `locationMode` / `locationActionModes` 与旧 GPIO coin 请求形状。
- 单店安装专用的 `PRISM_BOOTSTRAP_TOKEN_HASH` 环境声明。

## 当前功能的归位

- `billing-compat.ts` 改为 `billing.ts`：计费初始化、操作结果和成员账务权限仍由当前 UI 使用。
- `staff/settings` 的读取和写入归入正式 `staffRouter`，保留 owner 权限校验。
- MCP 使用的批量结账入口归入正式 `staffRouter`，保留权限与幂等保护。
- machine login 使用的显式店铺查询归入 `resources/shop-lookup.ts`，没有默认店铺或首店回退。
- `doorSummary` 仍由当前门锁面板调用。

## 数据与当前协议

数据库升级、PRiSM Neo 导入、已有设备记录的能力转换，以及原生 Live Activity 当前使用的可选字段不属于无调用的路由包装器。它们处理仓内仍支持的数据和协议，继续保留；本次没有删除历史迁移文件或改变已保存数据的解释。

子模块均只扫描，未修改指针或提交。历史设计计划保留原文，并标注相关兼容方案已退役。
