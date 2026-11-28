# dsh-wx-mirror（中文说明）

DSH Web 的「单线镜像」微信 iLink 插件。微信只是**当前网页会话**的远程键盘和屏幕，不是另一个机器人会话。

## 它做什么

- 微信发来的文字、语音转写、图片、文件、视频，都投递进网页端正在使用的同一个会话。
- 该会话的模型回复在 `turn/end` 时原样回推给最近一个微信发送者。
- 网页端自己打字产生的回复也会镜像回微信。

## 明确不做的事

- 不建话题、不建第二个 agent、不显示命令菜单。
- **不选模型、不直接调用模型 API**。模型完全由 DSH 运行时默认决定，选择权归用户。
- 不要同时让 `dsh-im` 轮询同一个微信账号，否则两个轮询器会争抢游标。

## 安装

```bash
# 从已发布包安装
dsh plugin --profile web add dsh-wx-mirror

# 从本地源码安装
dsh plugin --profile web add link:/path/to/dsh-wx-mirror
```

profile 中注册 bundle patch（使用全新 id，避免与 dsh-im 冲突）：

```yaml
- insert:
    - id: weixin-mirror
      name: dsh-wx-mirror
```

配置示例：

```yaml
- id: weixin-mirror
  name: dsh-wx-mirror
  config:
    enabled: true
    allowedUsers:
      - "<你的微信 from_user_id>"
```

## 配置项

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 设为 `false` 停止轮询。 |
| `allowedUsers` | 记住最近发送者 | 允许的 `from_user_id`；也可用 `DSH_WX_MIRROR_ALLOWED_USERS`（逗号分隔）。未配置时采用「首次接受即记住」的信任模型。 |
| `tokenRef` | `DSH_WEIXIN_BOT_TOKEN` | 凭据引用名；也会自动识别 DSH 凭据里带后缀的 `*_WEIXIN_BOT_TOKEN_*` 项。 |
| `dshHome` | `$DSH_HOME` 或 `~/.dsh` | DSH 数据目录，凭据、存储与状态文件都从它推导。 |
| `dataDir` | `<dshHome>/weixin` | 覆盖 `mirror-status.json` / `mirror-state.json` 的写入目录。 |
| `weixinApiPath` | 自动探测 | `dsh-im` 的 `weixin-api.mjs` 路径，默认在 `<dshHome>/profiles/web` 下查找。 |
| `wrapEnabled` | `true` | 是否对发出的文本应用微信排版 v10 折行。 |
| `wrapWidth` | `40` | 目标行宽（半角单位，40 = 20 个汉字宽）。 |

Token 只在运行时从凭据或环境变量读取，绝不写入包、README、状态文件或日志。

## 媒体支持

图片会复用 `dsh-im` 的解密逻辑下载并调用 `attachments.saveImage` 保存；文件与视频调用 `attachments.saveFile` 存入同一个会话；语音转写按文本处理。超过 25 MiB 的媒体会被拒绝。

回复发出前会去掉 Markdown 标记，让微信显示的内容和网页一致；随后按微信排版 v10 规则折行（每行填满 20 个汉字宽，行首标点回吸），与独立推送脚本 `wx_push.py` 的输出一致；长文本按换行切分为不超过 1600 字的片段。

## 隐私与安全

包内不含任何 IP、账号 ID、token 或机器路径。`npm test` 会自动做隐私扫描。状态与游标文件权限为 `0600`。报告问题请发邮件至 **cfeivo@gmail.com**，不要附带 token、用户 ID 或聊天记录。

## 开发与发布

```bash
npm test           # 隐私扫描 + 语法检查
npm pack --dry-run # 检查 tarball 内容
```

上架前见 [PUBLISH.md](PUBLISH.md)；填写你自己的公开仓库地址，不要写入私人地址。
