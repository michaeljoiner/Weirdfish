# phone-seed

Phone shell, built-in web apps, themes, Hyprland configuration and on-device documentation. The image build copies this
folder to `~/phone` on the device as a git repository so agent changes can be tracked and reverted.

| Path | Contents |
|---|---|
| `shell/` | Node server (`server.mjs`, `/api/*` routes), home screen UI (`shell/ui/`), WebKitGTK window and Wayland session lock |
| `apps/` | Built-in web apps: Camera, Photos, Files, Notes, Clock, Calendar, Weather, Messages and others |
| `theme/` | Themes, wallpapers and icons |
| `hypr/` | Hyprland configuration |
| `systemd/` | Systemd user units |
| `bin/` | CLI helpers for users and agents (`app-new`, `app-check`, `hypr`, `notify`) |
| `docs/` | On-phone guides: shell, apps, API, mods and hardware notes |
| `AGENTS.md` | Instructions loaded by on-device agents (`CLAUDE.md` and `GEMINI.md` point to it) |
| `sites/` | Web-app shortcuts offered during first-boot setup |

See [docs/SHELL.md](docs/SHELL.md) and [docs/API.md](docs/API.md) for architecture and API details, and
[docs/PORTING.md](../docs/PORTING.md) for reusing the shell on another device.
