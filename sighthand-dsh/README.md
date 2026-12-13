# dsh-use-your-real-browser

> DSH 侧插件：把 `browser_*` 系列工具接到你真实在用的 Chrome 上。

安装本插件后，DSH 的 agent 可以看当前页面的真实渲染结果，并把「点这里」「输入这个」变成真实标签页里的输入。截图、点击、输入全部由配套的 Chrome 扩展（[Use Your Real Browser](https://github.com/QqiqiQ/dsh-use-your-real-browser) 仓库里的 `sighthand-extension/`）在你自己的浏览器里执行，所以登录态、扩展、字体和 DRM 表现都是真的。

## 安装

从 DSH 插件市场搜索 "Use Your Real Browser"，或直接装 Release 里的预构建包：

```powershell
dsh plugin --profile web add "https://github.com/QqiqiQ/dsh-use-your-real-browser/releases/latest/download/dsh-use-your-real-browser.tgz"
```

npm 上也发布了同一个包：

```powershell
dsh plugin --profile web add dsh-use-your-real-browser
```

还需要在 Chrome 里加载扩展：`chrome://extensions` → 打开开发者模式 → 「加载已解压的扩展程序」→ 选中解压后的 `sighthand-extension/`（Release 里提供了 `sighthand-extension.zip`）。

装完重启 `dsh web`。

## 配对

1. 重启后调用一次 `browser_status`，未配对时返回一个 6 位配对码。
2. 在扩展侧边栏输入该码，配对完成。
3. token 失效时 `browser_status` 会返回 `repair: true` 和新码，重新输入即可轮换 token。

## 工具

`browser_status`、`browser_open`、`browser_look`、`browser_click`、`browser_type`、`browser_press`、`browser_scroll`、`browser_navigate`、`browser_hover`、`browser_right_click`、`browser_drag`、`browser_frame`、`browser_run_steps`、`browser_dialog`、`browser_media`

几个约定：

- 定位优先级：`ref`（e1/e2…）> `text` > 截图百分比 `x,y`；坐标只在动作当下的那张截图里有效。
- 截图两档：`viewport` / `full`；`expand: nested|all|page` 先展开内嵌滚动区再截，超长自动纵向分片并在 `meta.tiles` 里给位置。
- 执行通道：`mode: auto|dom|cdp`；`auto` 默认走 DOM，需要可信鼠标/键盘事件时用 CDP（需要在浏览器里授权）。
- 动作后自动回一张新截图，一次调用完成「做 → 看结果」。
- `browser_run_steps` 把最多 40 个动作串成一条脚本，失败即停并返回 `failedAt` / `code` / `error`。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `port` | `17321` | 本地 WebSocket 端口；被占用时顺延到 17330 |
| `extensionId` | 空 | 固定扩展 ID 用于 Origin 白名单；为空时接受任意 `chrome-extension://` Origin |
| `cdpAuth` | `manual` | `manual` / `auto`，可被扩展侧边栏覆盖 |
| `stateDir` | `%USERPROFILE%\.dsh\browser-bridge\` | token 与配对状态 |
| `requestTimeoutMs` | `30000` | 单次请求超时 |

## 安全边界

- 只监听 `127.0.0.1`，扩展 Origin + token 双校验，配对码一次性。
- 危险动作（下载、跨窗口接管、改权限）需要确认；密码 / 2FA 输入默认拦截。
- 审计只记动作与目标，不记输入值，不保存截图内容。
- `chrome.debugger` 只在需要整页 / 可信事件时挂载，用完即卸。

## 要求

Node ≥ 22.13，Chrome ≥ 116（`sidePanel`）。

## 许可

MIT
