# Use Your Real Browser — Chrome 扩展

> 配套 [dsh-use-your-real-browser](https://github.com/QqiqiQ/dsh-use-your-real-browser) 插件的浏览器侧：截真实页面、执行点击 / 输入 / 滚动，侧边栏负责配对、预览、下载和急停。

## 加载

1. 打开 `chrome://extensions`，开启「开发者模式」。
2. 点「加载已解压的扩展程序」，选择本目录（或解压后的 `sighthand-extension/`）。
3. 先在 DSH 里启动 Bridge 插件，拿到 6 位配对码。
4. 点工具栏图标打开侧边栏，输入配对码；之后可以新建或绑定工作窗口、接管标签页。

首次以「加载已解压」方式安装时，Chrome 会给扩展分配一个随机 ID。Bridge 默认接受任意 `chrome-extension://` Origin 并记录警告；想固定白名单，把该 ID 填进插件配置的 `extensionId`。

## 侧边栏

- **配对 / 重连**：输入 6 位码；连不上时可点「重新连接」重扫本地端口。
- **工作窗口**：新建一个受控窗口，或把现有标签页纳入受控列表。
- **预览 / 下载**：查看最近一张截图，必要时手动保存。
- **急停**：立刻停止所有在途动作。
- **指定输入框 / 字幕层**：按站点记住选择器，用于框架模式和自定义字幕。

## 权限说明

| 权限 | 用途 | 备注 |
|---|---|---|
| `tabs` | 读标签 URL / 标题、切换、关闭 | 必需 |
| `scripting` | 按需注入 content script | 必需 |
| `storage` | 保存设置与配对 token | 必需 |
| `sidePanel` | 侧边栏面板 | Chrome 114+ |
| `downloads` | 手动下载截图 | 必需 |
| `alarms` | service worker 保活与重连 | 必需 |
| `debugger` | 精确模式：整页截图、可信鼠标/键盘事件 | 必需权限（Chrome 不允许标为 optional）；是否 attach 由 `cdpAuth` 控制 |
| `webNavigation` | 精确追踪 `target=_blank` 新标签 | 可选，默认关 |
| `<all_urls>` host | `captureVisibleTab` 与 content script 注入 | 必需，Chrome 会显示宽权限提示 |

## 安全边界

- 只连 `127.0.0.1` 的 Bridge，Origin + token 双校验。
- 危险动作需要人工确认；密码 / 2FA 输入默认拦截。
- 只记录动作与目标，不记录输入值，不保存截图内容。

## 许可

MIT
