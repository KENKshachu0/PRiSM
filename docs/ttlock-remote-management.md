# TTLock 后台远程管理

后台设备详情的「更多远程功能」提供 81 项查询、配置与凭据管理操作。操作目录由服务端白名单生成，网页按目录绘制具名字段，不允许提交任意 TTLock URL、账号令牌、门锁编号或蓝牙同步类型。玩家页与 App Clip 不新增管理入口。

## 已接入的范围

- 锁时间读取与校准、名称、管理员密码、自动闭锁；反锁、防撬、重置按钮、声音、音量、开门方向、未关门报警、非法尝试报警。
- 多时段常开、时段开始自动开锁与工作时段。常开使用官方 `lock/configurePassageMode` 和 `cyclicConfig`；检测到多时段或自动开锁时，原单时段编辑区不再覆盖它，使用高级表单管理。
- 自定义/随机密码（单次、永久、限时、各类循环）、修改密码/名称/有效期、删除。
- IC 卡远程添加（支持两种字节序）、列表、改名、改有效期、删除；已录入指纹的列表、改名、改有效期与删除。
- 电子钥匙发送、列表、冻结/解冻、管理授权/撤销、名称和远程开锁权限、有效期、删除及开锁链接。
- 人脸照片文件（300KB–2MB，经 multipart 提取特征）、HTTPS 地址/特征数据的远程下发、列表、改名、有效期与删除；已有掌静脉的列表、改名、有效期和删除。
- 云端随机二维码与远程自定义二维码、列表、内容获取、修改、删除与清空；云端随机二维码修改/删除使用明确的云端模式，不伪装成锁内删除。
- 遥控器列表和名称/有效期修改，无线键盘列表/改名，门磁查询/改名/开关记录。
- 文档明确支持的 Wi-Fi 唤醒异步密码添加、掌静脉有效期修改/删除。成功响应只表示云端已接受，后台提示等待门锁唤醒并重新查询，不声称已经写入门锁。

实际支持由型号、固件、功能位、网关或 Wi-Fi 连接决定；不支持时展示错误码，不回退到“仅更新云端”的蓝牙同步接口。普通远程请求固定使用网关/Wi-Fi 模式 2，异步使用明确支持的模式 4，云端二维码模式 0；每锁请求串行，单次网络超时 35 秒（官方网关远程请求可耗时 30 秒）。

## 权限、记录与重试

目录和执行入口均要求现有商户资源配置权限（店主、活跃 owner/manager 员工或平台管理员），禁止 viewer、已停用的普通员工映射、普通玩家及停用资源操作。门锁编号始终取自已授权资源。所有按凭据编号操作的接口先从当前锁的分页列表核验归属；不能用同一 TTLock 账号跨锁操作其他店铺的凭据。

写入通过 `door.manage` 设备动作，复用设备总线的请求、结果、来源、权限和操作记录。只存操作标识、中文名称和使用服务端密钥计算的请求摘要；密码、完整请求参数、照片/特征数据、开锁链接与响应只存在于当前请求内。响应只返回明确允许的展示字段，不返回厂商 `lockData`、access token 或生物特征模板。厂商错误只记录错误码，避免其错误消息回显凭据。只读查询不创建设备动作或播报。管理接口响应均禁止缓存。

写请求包含 UUID `operationId`，以店铺内操作锁串行处理重复请求。已成功的重复请求返回 `replayed: true, result: null`，不会再次下发；请求摘要不同返回 `409 OPERATION_CONFLICT`。已失败或结果未确认的请求不能用同一编号再次下发，返回 `409 TTLOCK_OPERATION_UNCONFIRMED`；先查询实际状态，再由员工决定是否创建新操作。敏感响应不落库，因此不能从重试中恢复，须重新查询。

删除/清空、冻结/授权和生成清除密码需要表单确认；单次或普通随机密码无需确认。周期凭据的每天时段统一，锁工作/常开配置最多五个时段。日期输入使用浏览器时区，传输为毫秒时间戳；每周时段的时分是门锁当地时间。

## API

- `GET /api/v1/merchant/machines/:id/door/management` → `{ operations }`（中文分组、字段类型、范围、选项与确认规则）。
- `POST` 同一路径 → `{ completed, replayed, result }`，参数为 `{ operationId, command, parameters, confirmed? }`。`result` 为具名展示行和可选分页信息，普通成功没有额外数据；不会暴露任意厂商原始对象。

```json
{
  "operationId": "00000000-0000-4000-8000-000000000001",
  "command": "lock.auto_lock",
  "parameters": { "seconds": 10 }
}
```

`SESSION_SECRET`（或 `URL_ENCRYPTION_KEY`）用于请求摘要。每周时段输入为 `cyclicConfig: [{ weekDays: [1,2], isAllDay: false, startMinutes: 480, endMinutes: 1080 }]`，服务端按接口转换为厂商的逐日或多时段格式。永久有效期使用成对的 `startDate: 0, endDate: 0`；厂商明确不支持将凭据改为永久的有效期修改会拒绝这种请求。

## 不属于可直接远程下发的接口

新增指纹、新增掌静脉、锁初始化/重置、酒店卡扇区、锁固件升级、配件绑定，以及 IC 卡/指纹/人脸/遥控器的一键清空依赖现场 APP SDK。相应云接口只同步已经完成的蓝牙操作，不能用于远程写锁，因此不开放。云端删除锁、转移锁/网关、用户账户管理、分组和水电表不是当前门锁的远程控制功能，也不放进此面板。

官方依据：[网关能力与超时](https://euopen.ttlock.com/document-pages/en/userGuide/gateway)、[锁设置](https://euopen.ttlock.com/document-pages/en/cloud/lock/updateSetting)、[常开时段](https://euopen.ttlock.com/document-pages/en/cloud/lock/configurePassageMode)、[密码](https://euopen.ttlock.com/document-pages/en/cloud/passcode/add)、[IC 卡](https://euopen.ttlock.com/document-pages/en/cloud/card/add)、[指纹边界](https://euopen.ttlock.com/document-pages/en/cloud/fingerprint/add)、[人脸](https://euopen.ttlock.com/document-pages/en/cloud/face/add)、[二维码](https://euopen.ttlock.com/document-pages/en/cloud/qrCode/add)。

## 操作目录

| 标识 | 后台操作 | 厂商接口 | 固定远程参数 |
| --- | --- | --- | --- |
| `clock.read` | 读取门锁时间 | `/v3/lock/queryDate` |  |
| `clock.sync` | 校准门锁时间 | `/v3/lock/updateDate` |  |
| `lock.rename` | 修改云端门锁名称 | `/v3/lock/rename` |  |
| `lock.auto_lock` | 自动闭锁时间 | `/v3/lock/setAutoLockTime` | type=2 |
| `lock.admin_password` | 修改管理员密码 | `/v3/lock/changeAdminKeyboardPwd` | changeType=2 |
| `setting.2` | 反锁 | `/v3/lock/updateSetting` | type=2, changeType=2 |
| `setting.2.read` | 查询反锁 | `/v3/lock/querySetting` | type=2 |
| `setting.3` | 防撬报警 | `/v3/lock/updateSetting` | type=3, changeType=2 |
| `setting.3.read` | 查询防撬报警 | `/v3/lock/querySetting` | type=3 |
| `setting.4` | 重置按钮 | `/v3/lock/updateSetting` | type=4, changeType=2 |
| `setting.4.read` | 查询重置按钮 | `/v3/lock/querySetting` | type=4 |
| `setting.6` | 门锁声音 | `/v3/lock/updateSetting` | type=6, changeType=2 |
| `setting.7` | 开门方向 | `/v3/lock/updateSetting` | type=7, changeType=2 |
| `setting.7.read` | 查询开门方向 | `/v3/lock/querySetting` | type=7 |
| `setting.8` | 音量 | `/v3/lock/updateSetting` | type=8, changeType=2 |
| `setting.door_alarm` | 门未关报警延迟 | `/v3/lock/updateSetting` | type=11, changeType=2 |
| `working.read` | 查询工作时段 | `/v3/lock/getWorkingMode` |  |
| `working.set` | 设置工作时段 | `/v3/lock/configWorkingMode` | type=2 |
| `passage.read` | 查询常开时段 | `/v3/lock/getPassageModeConfiguration` |  |
| `passage.set` | 设置多时段常开与自动开锁 | `/v3/lock/configurePassageMode` | type=2 |
| `alarm.read` | 查询非法尝试报警设置 | `/v3/lock/getExtraSetting` | type=1 |
| `alarm.set` | 设置非法尝试报警 | `/v3/lock/updateUnauthorizedAttemptAlert` | type=2 |
| `passcodes.list` | 密码列表 | `/v3/lock/listKeyboardPwd` | orderBy=1 |
| `passcodes.add` | 添加自定义密码 | `/v3/keyboardPwd/add` | addType=2 |
| `passcodes.generate` | 生成随机密码 | `/v3/keyboardPwd/get` |  |
| `passcodes.rename` | 密码改名 | `/v3/keyboardPwd/change` |  |
| `passcodes.password` | 修改密码 | `/v3/keyboardPwd/change` | changeType=2 |
| `passcodes.period` | 修改密码有效期 | `/v3/keyboardPwd/change` | changeType=2 |
| `passcodes.delete` | 删除密码 | `/v3/keyboardPwd/delete` | deleteType=2 |
| `passcodes.delete_by_code` | 按密码内容删除 | `/v3/keyboardPwd/deleteByCode` | deleteType=2 |
| `cards.add` | 远程添加 IC 卡 | `/v3/identityCard/addForReversedCardNumber` | addType=2 |
| `cards.add_original` | 按原字节序添加 IC 卡 | `/v3/identityCard/add` | addType=2 |
| `cards.list` | IC 卡列表 | `/v3/identityCard/list` | orderBy=1 |
| `cards.rename` | IC 卡改名 | `/v3/identityCard/rename` |  |
| `cards.period` | 修改IC 卡有效期 | `/v3/identityCard/changePeriod` | changeType=2 |
| `cards.delete` | 删除IC 卡 | `/v3/identityCard/delete` | deleteType=2 |
| `fingerprints.list` | 指纹列表 | `/v3/fingerprint/list` | orderBy=1 |
| `fingerprints.rename` | 指纹改名 | `/v3/fingerprint/rename` |  |
| `fingerprints.period` | 修改指纹有效期 | `/v3/fingerprint/changePeriod` | changeType=2 |
| `fingerprints.delete` | 删除指纹 | `/v3/fingerprint/delete` | deleteType=2 |
| `faces.list` | 人脸列表 | `/v3/face/list` | orderBy=1 |
| `faces.rename` | 人脸改名 | `/v3/face/rename` |  |
| `faces.period` | 修改人脸有效期 | `/v3/face/changePeriod` | type=2 |
| `faces.delete` | 删除人脸 | `/v3/face/delete` | type=2 |
| `faces.add` | 远程下发人脸照片 | `/v3/face/add` | addType=2 |
| `faces.feature` | 远程下发人脸特征 | `/v3/face/add` | addType=2 |
| `faces.photo` | 上传照片并远程下发人脸 | `/v3/face/add` | addType=2 |
| `ekeys.list` | 电子钥匙列表 | `/v3/lock/listKey` | orderBy=1 |
| `ekeys.send` | 发送电子钥匙 | `/v3/key/send` |  |
| `ekeys.delete` | 删除电子钥匙 | `/v3/key/delete` |  |
| `ekeys.freeze` | 冻结电子钥匙 | `/v3/key/freeze` |  |
| `ekeys.unfreeze` | 解冻电子钥匙 | `/v3/key/unfreeze` |  |
| `ekeys.authorize` | 授权管理电子钥匙 | `/v3/key/authorize` |  |
| `ekeys.unauthorize` | 取消管理权限电子钥匙 | `/v3/key/unauthorize` |  |
| `ekeys.rename` | 修改钥匙名称与远程权限 | `/v3/key/update` |  |
| `ekeys.period` | 修改钥匙有效期 | `/v3/key/changePeriod` |  |
| `ekeys.link` | 获取钥匙开锁链接 | `/v3/key/getUnlockLink` |  |
| `qr.list` | 二维码列表 | `/v3/qrCode/list` |  |
| `qr.add` | 添加云端随机二维码 | `/v3/qrCode/add` | addType=0 |
| `qr.custom` | 远程下发自定义二维码 | `/v3/qrCode/add` | addType=2 |
| `qr.update` | 修改二维码 | `/v3/qrCode/update` | changeType=2 |
| `qr.data` | 获取二维码内容 | `/v3/qrCode/getData` |  |
| `qr.delete` | 删除二维码 | `/v3/qrCode/delete` | deleteType=2 |
| `qr.clear` | 清空二维码 | `/v3/qrCode/clear` | type=2 |
| `palms.list` | 掌静脉列表 | `/v3/palmVein/list` |  |
| `palms.rename` | 掌静脉改名 | `/v3/palmVein/rename` |  |
| `palms.period` | 修改掌静脉有效期 | `/v3/palmVein/changePeriod` | type=2 |
| `palms.delete` | 删除掌静脉 | `/v3/palmVein/delete` | type=2 |
| `remotes.list` | 遥控器列表 | `/v3/remote/list` |  |
| `remotes.update` | 修改遥控器名称与有效期 | `/v3/remote/update` | changeType=2 |
| `keypads.list` | 无线键盘列表 | `/v3/wirelessKeypad/list` |  |
| `sensors.read` | 查询门磁 | `/v3/doorSensor/query` |  |
| `sensors.rename` | 门磁改名 | `/v3/doorSensor/update` |  |
| `keypads.rename` | 无线键盘改名 | `/v3/wirelessKeypad/rename` |  |
| `sensors.records` | 门磁开关记录 | `/v3/doorSensor/listRecord` |  |
| `qr.update_cloud` | 修改云端随机二维码 | `/v3/qrCode/update` | changeType=0 |
| `qr.delete_cloud` | 删除云端随机二维码 | `/v3/qrCode/delete` | deleteType=0 |
| `qr.clear_cloud` | 清空云端随机二维码 | `/v3/qrCode/clear` | type=0 |
| `passcodes.add_async` | Wi-Fi 唤醒后添加自定义密码 | `/v3/keyboardPwd/add` | addType=4 |
| `palms.period_async` | Wi-Fi 唤醒后修改掌静脉有效期 | `/v3/palmVein/changePeriod` | type=4 |
| `palms.delete_async` | Wi-Fi 唤醒后删除掌静脉 | `/v3/palmVein/delete` | type=4 |
