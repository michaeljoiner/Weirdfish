// node shell/test/name.test.mjs: the agent's name rules (shell/name.mjs, board #122).
import assert from "node:assert/strict";
import { checkName, DEFAULT_NAME, wakePhrases } from "../name.mjs";
assert.equal(DEFAULT_NAME, "Agent");
assert.equal(checkName("").name, "Agent");
assert.equal(checkName("  jarvis ").name, "Jarvis");
assert.equal(checkName("mister  robot").name, "Mister Robot");
assert.equal(checkName("Zoë").name, "Zoë");
assert.equal(checkName("ok o'neil").name, "Ok O'neil");
for (const bad of ["R2D2", "a b c d", "x", "Brrr", "Hey!", "a".repeat(25), "abcdefghijklmnopq"]) assert.ok(checkName(bad).error, "refused: " + bad);
assert.deepEqual(wakePhrases("Jarvis"), ["Hey Jarvis", "OK Jarvis"]);
console.log("name.test: ok");
