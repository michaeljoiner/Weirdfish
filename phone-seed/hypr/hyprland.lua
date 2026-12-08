-- OnePlus 10T phone session (Hyprland 0.56, Lua config).
-- This file lives in ~/phone/hypr and is linked from ~/.config/hypr.
-- Reload after editing: hyprctl reload
-- Command-line dispatchers use the classic names:
--   hyprctl dispatch takes Lua here; scripts use ~/phone/bin/hypr
--   (hypr home | workspace e+1 | exec foot | dpms toggle | closewindow ADDR)

-- Patch mods (#287, docs/MODS.md "Patch mods on native programs"): a mod may change this file. Only when a built
-- copy exists, bin/phone-launch --config says whether it is current; then it runs instead and this file stops here.
-- If it fails to load, the rest of this file runs (stock) and the launcher records it, so the server turns the mod off
-- and reloads. PHONE_CONFIG_PATCHED keeps the copy's own lines from asking again.
if not PHONE_CONFIG_PATCHED then
    local home = os.getenv("HOME")
    local built = (os.getenv("PHONE_MODS_DIR") or (home .. "/.local/share/phone/mods")) .. "/.built/hypr/hyprland.lua"
    local f = io.open(built, "r")
    if f then
        f:close()
        local launch = "/usr/bin/python3 " .. home .. "/phone/bin/phone-launch "
        local p = io.popen(launch .. "--config hypr/hyprland.lua")
        local want = p and p:read("*l")
        if p then p:close() end
        if want and want ~= "" then
            PHONE_CONFIG_PATCHED = true
            local ok, err = pcall(dofile, want)
            PHONE_CONFIG_PATCHED = nil
            if ok then return end
            print("hyprland.lua: the patched copy did not load: " .. tostring(err))
            os.execute(launch .. "--config-failed hypr/hyprland.lua")
        end
    end
end

local phone = os.getenv("HOME") .. "/phone"

-- 1080x2412 panel. Scale 2.4 (a 450x1005 logical screen) is "Default" in
-- Settings > Appearance > Display size, which saves ~/.local/share/phone/display.lua: the owner's choice lives outside
-- the repo, so a push, checkout or revert can never reset it (2026-11-08). ~/phone/hypr/display.lua is only the default.
local ok, display = pcall(dofile, os.getenv("HOME") .. "/.local/share/phone/display.lua")
if not ok or type(display) ~= "table" then ok, display = pcall(dofile, phone .. "/hypr/display.lua") end
if not ok or type(display) ~= "table" then display = {} end
-- Display sizes 2.7 and 3.375 have a whole logical width but not height (shell/appearance.mjs SCALES); without this Hyprland snaps them to 3.0.
hl.config({ debug = { disable_scale_checks = true } })
hl.monitor({
    output   = "DSI-1",
    mode     = "1080x2412@" .. tostring(display.refresh or 120),
    position = "0x0",
    scale    = tostring(display.scale or "2.4"),
})

-- Session environment, inherited by every app started from here (the shell
-- server gets it through dbus-update-activation-environment, below).
hl.env("XCURSOR_SIZE", "24")
hl.env("GDK_SCALE", "1")
hl.env("GDK_BACKEND", "wayland,x11")
hl.env("MOZ_ENABLE_WAYLAND", "1")
hl.env("QT_QPA_PLATFORM", "wayland;xcb")
hl.env("QT_WAYLAND_DISABLE_WINDOWDECORATION", "1")
hl.env("QT_AUTO_SCREEN_SCALE_FACTOR", "1")
-- Kirigami apps (and other KDE apps) use their phone layouts
hl.env("QT_QUICK_CONTROLS_MOBILE", "1")
hl.env("ELECTRON_OZONE_PLATFORM_HINT", "auto")
hl.env("SDL_VIDEODRIVER", "wayland,x11")
hl.env("CLUTTER_BACKEND", "wayland")
-- Links opened by agents and CLIs go through the shell to the default browser (docs/BROWSER.md)
hl.env("BROWSER", "/usr/local/bin/phone-open-url")
-- GStreamer (WebKitGTK pages, every playbin/decodebin app) decodes H.264, HEVC and VP9 on the iris V4L2
-- decoders (rank 257) since kernel #167 fixed the flushing-seek stall (docs/VIDEO.md "GStreamer and
-- seeking"). The software fallback for VP9 is FFmpeg's avdec_vp9, ranked above libvpx (127% against 187%
-- of a core at 1080p30). Rollback (2026-11-01): "v4l2vp9dec:NONE,avdec_vp9:257" keeps VP9 in software;
-- "v4l2h264dec:NONE,v4l2h265dec:NONE,v4l2vp9dec:NONE,avdec_vp9:257" keeps everything in software.
hl.env("GST_PLUGIN_FEATURE_RANK", "avdec_vp9:256,vp9dec:128")

hl.config({
    general = {
        gaps_in     = 0,
        gaps_out    = 0,
        border_size = 0,
        -- monocle: every window on a workspace fills the screen (a second
        -- window of an app does not split the phone screen in two).
        layout      = "monocle",
    },
    decoration = {
        rounding = 0,
        shadow   = { enabled = false },
        -- No compositor blur: the shell draws its own translucency, and blur costs GPU time on every
        -- frame a translucent surface is visible (docs/POWER.md). A blur behind the trays only (layer
        -- rule with blur and ignore_alpha) was accepted but drew nothing on 2026-10-17 (issue #239).
        blur     = { enabled = false },
    },
    animations = { enabled = true },
    input = {
        kb_layout = "us",
        touchdevice = { output = "DSI-1" },
    },
    cursor = {
        hide_on_touch = true,
        -- Touch-only phone: no pointer from the first frame (#358). hide_on_touch alone left the arrow on the boot and
        -- lock screens until the first tap. bin/cursor-mouse (started by bin/session-start) sets this to false while
        -- a mouse or touchpad is plugged in, and back after a config reload (docs/BOOT.md "Cursor").
        invisible = true,
    },
    misc = {
        disable_hyprland_logo    = true,
        disable_splash_rendering = true,
        force_default_wallpaper  = 0,
        background_color         = 0xff0b0b10,   -- ARGB: 0x0b0b10 alone is fully transparent
        -- phone-memd freezes background apps; Hyprland must not offer to kill a frozen one
        -- ("not responding" dialog) when it is woken or listed.
        enable_anr_dialog        = false,
        -- The lock screen is a session lock (shell/phone-locker.py). If the locker dies the session stays locked.
        -- Off: when true, Hyprland gave the lock to any new lock client even while the locker held it, so any
        -- Wayland client (a sandboxed app too) could lock and unlock at once (task #4, 2026-11-03). The restarted
        -- locker turns it on only for its own takeover and off again (phone-locker.py lock_restore).
        allow_session_lock_restore = false,
    },
    -- XWayland apps get the panel's real pixels (sharp) and size themselves: Steam is the only
    -- X client outside gamescope, and bin/phone-steam gives its desktop UI the display scale.
    -- Without this, Big Picture drew at 804x360 and was upscaled 3x (blocky text, issue #241).
    -- XWayland reads this only when it starts (with the session), not on a live change.
    xwayland = {
        enabled = true,
        force_zero_scaling = true,
    },
    ecosystem = {
        no_update_news   = true,
        no_donation_nag  = true,
    },
})

-- Motion (docs/SHELL.md, Motion). Speeds are in 100 ms units. Every leaf is set here: the old
-- single "global" speed of 8 gave windows, fades, layers and screen wake 800 ms each.
-- "phone" is the iOS-style ease out (fast start, long soft settle) the home page also uses.
local function anim(t)
    local ok2, err = pcall(hl.animation, t)
    if not ok2 then print("animation " .. tostring(t.leaf) .. ": " .. tostring(err)) end
end
pcall(hl.curve, "phone",    { type = "bezier", points = { {0.32, 0.72}, {0, 1} } })
pcall(hl.curve, "phoneOut", { type = "bezier", points = { {0.3, 0}, {0.8, 0.15} } })
anim({ leaf = "global",        enabled = true, speed = 3,   bezier = "phone" })
-- Home (workspace 1) to and from an app is a short crossfade: the home page draws the zoom
-- (launch ghost, arrival into the icon), so a compositor slide on top would be a second motion.
-- The pill's quick switch between apps sets "slide" for its own switch (phone-shell.py, switch_app).
anim({ leaf = "workspaces",    enabled = true, speed = 2.2, bezier = "phone", style = "fade" })
anim({ leaf = "windowsIn",     enabled = true, speed = 2.6, bezier = "phone", style = "popin 92%" })
anim({ leaf = "windowsOut",    enabled = true, speed = 1.6, bezier = "phoneOut", style = "popin 94%" })
-- Tiled resizes (keyboard up or down, rotation) move with the keyboard instead of an 800 ms drift.
-- phone-shell.py turns it off for 1 s at an app launch and puts MOVE_ANIM back: keep them in sync.
anim({ leaf = "windowsMove",   enabled = true, speed = 2.4, bezier = "phone" })
anim({ leaf = "fadeIn",        enabled = true, speed = 2.2, bezier = "phone" })
anim({ leaf = "fadeOut",       enabled = true, speed = 1.6, bezier = "phone" })
anim({ leaf = "fadeSwitch",    enabled = false })
anim({ leaf = "fadeDim",       enabled = false })
anim({ leaf = "fadeShadow",    enabled = false })
anim({ leaf = "border",        enabled = false })
anim({ leaf = "borderangle",   enabled = false })
anim({ leaf = "layers",        enabled = true, speed = 2.2, bezier = "phone", style = "fade" })
anim({ leaf = "fadeLayersIn",  enabled = true, speed = 2.0, bezier = "phone" })
anim({ leaf = "fadeLayersOut", enabled = true, speed = 1.4, bezier = "phone" })
anim({ leaf = "fadePopups",    enabled = true, speed = 1.4, bezier = "phone" })
-- Screen wake and sleep: 200 ms instead of 800 ms.
anim({ leaf = "fadeDpms",      enabled = true, speed = 2.0, bezier = "phone" })
anim({ leaf = "zoomFactor",    enabled = false })
-- The shell's own surfaces draw their motion themselves (the shade follows the finger from the
-- first pixel, the back arrow tracks the finger): a compositor fade on map would hide the first
-- frames. The keyboard slides up from the bottom edge like a phone keyboard and back down when it goes:
-- squeekboard's namespace is "osk", phone-osk's is "phone-osk" (that one only faded until 2026-10-21, and
-- leaving search showed it fade out on its own after the pane had gone).
local function layer(t)
    local ok2, err = pcall(hl.layer_rule, t)
    if not ok2 then print("layer rule " .. tostring(t.name) .. ": " .. tostring(err)) end
end
layer({ name = "shell-no-anim", match = { namespace = "^(phone-overlay|phone-strip|phone-backhint|phone-edge|phone-corner|phone-cornerhint|phone-nav|phone-motion|phone-rotate-button)$" }, no_anim = true })
layer({ name = "keyboard-slide", match = { namespace = "^(osk|phone-osk)$" }, animation = "slide" })

-- The home screen owns workspace 1; every app opens on its own workspace
-- (the shell server launches them with [workspace empty]).
hl.window_rule({
    name      = "home-screen",
    match     = { class = "phone.shell" },
    workspace = "1 silent",
})

-- Dialogs and popups float, centered, and never larger than the screen.
-- Windows with a parent (GTK/Qt dialogs) float by themselves; these rules
-- only center and cap them. A rule the running Hyprland does not know is
-- skipped with a config error instead of breaking the rest of the file.
local function rule(t)
    local ok2, err = pcall(hl.window_rule, t)
    if not ok2 then print("window rule " .. tostring(t.name) .. ": " .. tostring(err)) end
end
-- Waydroid (Android in a container) is started by a system service, not by `hypr exec`, so its
-- windows would open on the current workspace, home included, where there is no native nav bar
-- to leave them. Send them to their own empty workspace like any other app, tiled (never
-- fullscreen), so the status bar and the nav bar stay. "Waydroid" is the full UI, "waydroid.*"
-- the per-app windows of multi-window mode.
rule({
    name      = "waydroid-full",
    match     = { class = "^(Waydroid)$" },
    -- silent: the session's first surface opens and closes by itself at start, and following it
    -- left the screen on an empty workspace
    workspace = "empty silent",
    tile      = true,
})
rule({
    name      = "waydroid-apps",
    match     = { class = "^(waydroid\\..*)$" },
    workspace = "empty",
    tile      = true,
})
-- Floating windows (dialogs) keep their own size, never larger than this (#145: an exact size stretched every
-- dialog, a two-button confirm included, to 94% x 70%). File choosers get the full size (file-chooser-size below).
-- Never the home window (it floats too): this cap won over home-float's and shrank home to 376x625 in the middle of
-- the screen, with bars above and below, until the next fit_home (owner 2026-11-27: "sometimes the phone runs in the
-- wrong resolution"; journal: "home fit: [12, 134] [376, 625]" many times a day, mostly after the lock screen).
rule({
    name     = "floating-fit",
    match    = { float = true, class = "negative:^(phone\\.shell)$" },
    center   = true,
    max_size = "monitor_w*0.94 monitor_h*0.7",
})
-- The home window floats at the full screen size (floating-fit leaves it out): the status
-- and nav bars keep their exclusive zones all session and app windows keep one size, so a switch
-- between home and an app resizes nothing (a resize of the home window in view showed old WebKit
-- frames, 2026-10-19 applaunch recordings). phone-shell.py fit_home keeps it at 0,0 full size, or
-- above the keyboard while that is up on home. No window animations on it (nothing to see).
rule({
    name           = "home-float",
    match          = { class = "phone.shell" },
    float          = true,
    move           = "0 0",
    size           = "monitor_w monitor_h",
    max_size       = "monitor_w monitor_h",   -- over floating-fit's 94% x 70% cap, which kept home small after a Display size change
    no_anim        = true,
    suppress_event = "maximize",
})
-- The browser (docs/BROWSER.md): every tab and shared web app is a Chromium popup window with the
-- extension's app id; tabs live on the "browser" workspace, whose top gap leaves room for the
-- phone bar (config/chromium-webapp/bar.py sets the same at runtime).
rule({
    name              = "phone-browser-tabs",
    match             = { class = "^chrome-oagpnekhgaaicffknadfoiebfffcegak-Default$" },
    workspace         = "name:browser",
    focus_on_activate = true,
})
pcall(hl.workspace_rule, { workspace = "name:browser", gaps_out = { top = 60, bottom = 0 } })   -- bar.py BAR_H (the bar is at the top)
-- Web app windows (shared or per-app profile): a notification tap (client.focus / window.focus) or a deep
-- link navigating an open app window activates it through Wayland; allow Hyprland to switch to it.
rule({
    name              = "phone-webapp-activate",
    match             = { class = "^(chrome-.+_.+-Default)$" },
    focus_on_activate = true,
})
-- Chromium web apps share the browser's process (docs/BROWSER.md), so a web app opened while
-- Chromium already runs is a window of that process: the hypr exec workspace token is lost and
-- the window mapped on the home workspace, showed there over the grid, and was moved off it 150 ms
-- later (phone-shell evict_from_home), which showed home again mid-launch. Placing it on its own
-- workspace at map time makes the open one crossfade. Only windows that would land on home:
-- popups of an app already open (logins) stay on that app's workspace.
rule({
    name      = "webapp-own-workspace",
    match     = { class = "^(chrome-.+_.+-Default)$", workspace = "1" },
    workspace = "empty",
})
rule({
    name  = "dialog-titles",
    match = { title = "^(Open File|Save File|Save As|Choose.*|Select.*|Confirm.*|Authentication Required|Print)$" },
    float = true,
    center = true,
})
-- A web app whose page title starts with one of those words ("Select a plan") is an app, not a dialog (#145): it
-- stays a normal window. (Its file pickers come from the portal, another class, and still float.)
rule({
    name  = "webapp-titles-not-dialogs",
    match = { class = "^(chrome-.+)$", title = "^(Choose.*|Select.*|Confirm.*|Print)$" },
    tile  = true,
})
-- File choosers: room for the folder list, the full dialog size
rule({
    name   = "file-chooser-size",
    match  = { float = true, title = "^(Open File|Open Files|Save File|Save As|Select Folder|Choose Files?|Select Files?)$" },
    size   = "monitor_w*0.94 monitor_h*0.7",
    center = true,
})
-- The GTK portal's own windows (the "Allow apps to use the camera?" question, and the "Open With" chooser if anything
-- ever brings it back, board #357): they mapped tiled at their own width, 593 px on a 450 px screen with Cancel off
-- the left edge, and floating-fit never saw them. Float, capped and centred like every other dialog. By class, not
-- title (#145). The chooser itself is off (AppChooser=none in /etc/xdg-desktop-portal/hyprland-portals.conf).
rule({
    name     = "portal-dialogs",
    match    = { class = "^(xdg-desktop-portal-gtk)$" },
    float    = true,
    center   = true,
    max_size = "monitor_w*0.94 monitor_h*0.7",
})

-- Picture-in-picture (#239): Chromium's video PiP is a separate toplevel titled "Picture in picture" (web apps and
-- browser tabs alike). Wayland has no always-on-top hint, so the compositor does it: float, pin to every workspace (it
-- stays over the home screen and other apps), a small 16:9 window in the lower right corner above the nav bar. Split in
-- two so a property this Hyprland rejects costs only the second rule. Dragging, the corner snap, the close X and a tap
-- back into the page are phone-shell.py PipGrip (#247, #35); entering it is config/chromium-webapp/pip.js.
rule({
    name   = "pip-window",
    match  = { title = "^Picture in picture$" },
    float  = true,
    pin    = true,
    size   = "monitor_w*0.5 monitor_w*0.28125",
    move   = "monitor_w-window_w-12 monitor_h*0.62",
})
rule({
    name  = "pip-aspect",
    match = { title = "^Picture in picture$" },
    keep_aspect_ratio = true,
})
-- #35: rounded like a card (the rest of the phone has rounding 0), and it does not take the focus when it opens, so
-- home (search, the keyboard) or the app switched to keeps it. One property per rule, as above.
rule({
    name     = "pip-round",
    match    = { title = "^Picture in picture$" },
    rounding = 16,
})
rule({
    name  = "pip-nofocus",
    match = { title = "^Picture in picture$" },
    no_initial_focus = true,
})

-- Power key: screen on/off (and sleep if enabled). Volume keys: speaker
-- volume in PipeWire, capped at 100% (the amps have no speaker protection).
hl.bind("XF86PowerOff", hl.dsp.exec_cmd(phone .. "/bin/power-key"), { locked = true })
hl.bind("XF86AudioRaiseVolume", hl.dsp.exec_cmd(phone .. "/bin/vol-key up"), { locked = true, repeating = true })
-- Volume down goes through bin/vol-down: power + volume down takes a screenshot
-- (bin/screenshot), plain volume down runs `bin/vol down` (volume plus HUD pill).
hl.bind("XF86AudioLowerVolume", hl.dsp.exec_cmd(phone .. "/bin/vol-down"), { locked = true, repeating = true })
-- Media keys (wired and Bluetooth headsets, keyboards): the MPRIS player that is playing, else the last one
-- (Player, the browser, ...), also on the lock screen. issue #811.
hl.bind("XF86AudioPlay", hl.dsp.exec_cmd("playerctl play-pause"), { locked = true })
hl.bind("XF86AudioPause", hl.dsp.exec_cmd("playerctl pause"), { locked = true })
hl.bind("XF86AudioStop", hl.dsp.exec_cmd("playerctl stop"), { locked = true })
hl.bind("XF86AudioNext", hl.dsp.exec_cmd("playerctl next"), { locked = true })
hl.bind("XF86AudioPrev", hl.dsp.exec_cmd("playerctl previous"), { locked = true })

-- The server and the home window are systemd user services (logs:
-- journalctl --user -u phone-server -u phone-shell); they need the
-- session's Wayland environment first.
hl.on("hyprland.start", function ()
    -- With a lock screen passcode the session starts locked (after a boot and after a compositor restart), and the
    -- lock comes first: bin/session-start writes the flag, starts phone-locker, waits (no time limit, #176) for "session
    -- locked", then starts phone-server, phone-shell and the rest (2026-11-04, docs/SECURITY.md "Passcode").
    -- Boot screen first: the image and moving bar of the fbdev splash (Weirdfish, Arch Linux ARM), from the compositor's
    -- first frame until the session lock is held (or 6 s without a passcode). A layer that takes no input; it covered
    -- about 5 s of flat background before the lock screen (initramfs/src/splash-wl.c, docs/BOOT.md).
    hl.exec_cmd("/usr/local/bin/ovaltine-splash-wl")
    hl.exec_cmd(phone .. "/bin/session-start")
    -- On-screen keyboard: phone-osk, or squeekboard after `switch.sh squeekboard` (docs/KEYBOARD.md).
    hl.exec_cmd("sh -c '[ -x /usr/local/lib/phone-osk/switch.sh ] && exec /usr/local/lib/phone-osk/switch.sh login; exec squeekboard'")
    -- Notifications: phone-notifyd owns org.freedesktop.Notifications (it replaced
    -- mako); phone-overlay draws banners and the two trays above every app.
    hl.exec_cmd("systemctl --user restart phone-hapticd phone-notifyd")
    -- Screen timeout, dim and auto battery saver (phone-idled) and the thermal policy
    -- (phone-thermald). Their units say WantedBy=graphical-session.target, but nothing in this
    -- session activates that target, so they must be started here like the ones above
    -- (found 2026-10-16: phone-idled had not run after reboots).
    hl.exec_cmd("systemctl --user restart phone-idled phone-thermald")
    -- Secret store for agent logins (Antigravity keeps tokens there). The
    -- session autologins, so the keyring has an empty password.
    hl.exec_cmd("sh -c 'printf \"\" | gnome-keyring-daemon --replace --unlock --components=secrets >/dev/null'")
end)
