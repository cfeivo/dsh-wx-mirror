# dsh-wx-mirror

Single-line WeChat iLink mirror for DSH Web.

WeChat is only a remote keyboard and a remote screen for the **current DSH web session**:

- Incoming text, voice transcripts, images, files and videos are delivered into the same web session the Web UI is using.
- Assistant output from that session is mirrored back to the last WeChat sender when `turn/end` fires.

There are no topics, no separate agents, no command menus and **no model selection**. The plugin never calls a model API by itself; the model is whatever DSH's runtime default is.

## Install

```bash
# From a published package / tarball
dsh plugin --profile web add dsh-wx-mirror

# From a local checkout
dsh plugin --profile web add link:/path/to/dsh-wx-mirror
```

Register the bundle patch in the profile with a fresh id:

```yaml
- insert:
    - id: weixin-mirror
      name: dsh-wx-mirror
```

Example profile config:

```yaml
- id: weixin-mirror
  name: dsh-wx-mirror
  config:
    enabled: true
    allowedUsers:
      - "<your-wechat-user-id>"
```

Do not let `dsh-im` poll the same WeChat account at the same time; clear its account list if you use this mirror.

## Configuration

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Set `false` to disable polling. |
| `allowedUsers` | remembered last sender | Allowed `from_user_id` values. Also accepts `DSH_WX_MIRROR_ALLOWED_USERS` (comma separated). |
| `tokenRef` | `DSH_WEIXIN_BOT_TOKEN` | Credential reference. The plugin also finds suffixed `*_WEIXIN_BOT_TOKEN_*` refs in DSH credentials automatically. |
| `dshHome` | `$DSH_HOME` or `~/.dsh` | DSH data home. Storage, credentials and state files are derived from it. |
| `dataDir` | `<dshHome>/weixin` | Override where `mirror-status.json` / `mirror-state.json` are written. |
| `weixinApiPath` | auto | Path to `dsh-im`'s `weixin-api.mjs` helper. Auto-detected under `<dshHome>/profiles/web`. |
| `wrapEnabled` | `true` | Apply the WeChat layout v10 line wrapper to outgoing text. |
| `wrapWidth` | `40` | Target line width in half-width units (40 = 20 full-width Chinese characters). |

The iLink token is read from DSH credentials or the environment. It is never written into the package, README, status file or logs. With no explicit `allowedUsers`, the first accepted sender is remembered (trust-on-first-use) and only that sender is accepted afterwards.

## Media support

Images are downloaded, decrypted with the same helpers as `dsh-im`, and saved via `attachments.saveImage`. Files and videos are saved via `attachments.saveFile` into the same session. Voice transcripts are treated as text. Media larger than 25 MiB is rejected.

## Development

```bash
npm test          # privacy scan + syntax checks
npm pack --dry-run
```

See [PUBLISH.md](PUBLISH.md) before submitting to a plugin market.

中文说明见 [README.zh-CN.md](README.zh-CN.md)。

## Contact

Author contact: **cfeivo@gmail.com**. Please report bugs or security issues there; do not include tokens or private chat history.
