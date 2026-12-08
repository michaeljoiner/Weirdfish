// Is the phone locked? (ui lane, board #69, security review #68.) server.mjs keeps the lock's state in the flag file
// $XDG_RUNTIME_DIR/phone-locked (setLocked writes or removes it in the same step as its own `locked`), so a module can
// refuse a change on a locked phone without a place in server.mjs's LOCK_GUARD. The answer matches the server's.

import fs from "node:fs";
import path from "node:path";
import { RUN_DIR } from "./util.mjs";

const FLAG = path.join(RUN_DIR, "phone-locked");
export const isLocked = () => fs.existsSync(FLAG);
export const LOCKED = { ok: false, code: "locked", error: "The phone is locked: unlock it first, then try again." };
// for handle(): the refusal while locked, else null
export const lockRefusal = () => (isLocked() ? { ...LOCKED } : null);
