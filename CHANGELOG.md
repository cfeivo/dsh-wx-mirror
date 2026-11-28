# Changelog

## 1.0.1

- Integrated the WeChat layout v10 line wrapper into the mirror's outgoing text path. It is now self-contained in the plugin (no dependency on an external push helper) and configurable via `wrapEnabled` / `wrapWidth`.

## 1.0.0

- Initial market-ready release of the single-line WeChat iLink mirror.
- Text, voice transcripts, images, files and video are mirrored into the current web session.
- All runtime paths, credential references, allowed senders and media helpers are configurable; no host-specific values are baked in.
- Added privacy self-check, README, MIT license and publish notes.
