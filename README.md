# Use Your Real Browser

> Let a DSH agent see the page your actual Chrome renders, and turn "click here / type this" into real input in that window — with a side panel that keeps a human in the loop.

把 AI 接到你**真实在用的 Chrome** 上：截图来自真实渲染的页面，点击和输入落进真实标签页。不是另开一个干净的浏览器，也不是无头模式——你登录的会话、插件、字体、DRM 表现都是真的。

## 两个部件

| 部件 | 位置 | 做什么 |
|---|---|---|
| **Bridge**（DSH 插件） | `sighthand-dsh/` | 在 `127.0.0.1` 起 WebSocket 服务，向 DSH 注册 15 个 `browser_*` 工具，把截图转成 DSH 附件 |
| **Eye**（Chrome MV3 扩展） | `sighthand-extension/` | 真正截图、执行点击/输入/滚动、管理受控标签页，侧边栏负责配对、预览、下载、急停 |

```text
DSH Agent
  │ browser_look / browser_click / browser_type / ...
  ▼
Bridge（DSH host plugin，Node） ── ws://127.0.0.1:17321 ──▶ Eye（Chrome 扩展）
                                                              │ chrome.tabs / scripting / debugger
                                                              ▼
                                                     你真实 Chrome 窗口里的受控标签页
```

- Bridge 不直接碰页面，只做工具面、协议、鉴权、超时、图片附件搬运。
- Eye 不直接面对模型，只回答 Bridge 的请求。
- 默认隔离：AI 用 `browser_open` 自建一个普通窗口，动作限制在受控列表内；要动你已有的窗口，得显式 `attach`。

## 安装

1. **装扩展**：从 [Releases](https://github.com/QqiqiQ/dsh-use-your-real-browser/releases/latest) 下载 `sighthand-extension.zip` 解开，或直接 `git clone` 本仓库；打开 `chrome://extensions` → 打开开发者模式 → 「加载已解压的扩展程序」选中 `sighthand-extension/`。
2. **装插件**：

   ```bash
   dsh plugin add dsh-use-your-real-browser
   ```

   也可以在 DSH 市场里搜 Use Your Real Browser。插件只依赖一个运行库 `ws`。

3. **配对**：重启 DSH 后调用一次 `browser_status`，未配对会返回 6 位配对码；在扩展侧边栏输入即可。token 失效时同一个工具会返回 `repair: true` 和一个新码，重新输入后 token 轮换。

要求：Node ≥ 22.13，Chrome ≥ 116（`sidePanel`）。

## 工具面（15 个）

`browser_status`、`browser_open`、`browser_look`、`browser_click`、`browser_type`、`browser_press`、`browser_scroll`、`browser_navigate`、`browser_hover`、`browser_right_click`、`browser_drag`、`browser_frame`、`browser_run_steps`、`browser_dialog`、`browser_media`

几个约定：

- 定位优先级 `ref`（e1/e2…）> `text` > 截图百分比 `x,y`；坐标只有动作当下那一张截图有意义，滚一下就不成立了。
- 截图两档 `viewport` / `full`；`expand: nested|all|page` 先展开内嵌滚动区再截，超长自动纵向分片并在 `meta.tiles` 里给位置。
- 执行通道 `mode: auto|dom|cdp`：`auto` 默认走 DOM，需要可信鼠标/键盘事件时用 CDP（要浏览器授权，默认 `manual` 由人确认）。
- 动作后自动回一张新截图，一次调用完成「做 → 看结果」。
- `browser_run_steps` 把最多 40 个动作串成一条脚本，失败即停并返回 `failedAt` / `code` / `error`。

## 安全边界

- 只监听 `127.0.0.1`；扩展 Origin + token 双校验；配对码一次性。
- 危险动作（下载、跨窗口接管、改权限）需要确认；密码/2FA 输入默认拦截。
- 审计只记动作与目标，不记输入值、不存截图内容。
- `chrome.debugger` 只在需要整页/可信事件时挂载，用完即卸。

## 许可

MIT，见 [LICENSE](LICENSE)。
