# phone-seed

The phone shell: everything the owner sees. The image build copies this folder to `~/phone` on the phone as a git
repository, so agents can change it and every change can be undone.

| Path | What it is |
|---|---|
| `shell/` | The Node server (`server.mjs`, the `/api/*` routes), the home screen UI (`shell/ui/`), the WebKitGTK window and the session lock |
| `apps/` | The built-in web apps: Camera, Photos, Files, Notes, Clock, Calendar, Weather, Messages and more |
| `theme/` | Themes, wallpapers, icons |
| `hypr/` | The Hyprland configuration |
| `systemd/` | The user units that run it all |
| `bin/` | Helpers for the owner and for agents (`app-new`, `app-check`, `hypr`, `notify`) |
| `docs/` | The on-phone guides: shell, apps, API, mods, hardware notes. Agents read them; so can you |
| `AGENTS.md` | The instructions every agent on the phone reads (`CLAUDE.md` and `GEMINI.md` point to it) |
| `sites/` | The popular sites offered as web apps in setup |

Start with [docs/SHELL.md](docs/SHELL.md) and [docs/API.md](docs/API.md). Reusing the shell on another phone:
[docs/PORTING.md](../docs/PORTING.md).
