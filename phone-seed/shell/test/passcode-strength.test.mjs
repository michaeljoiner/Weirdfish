// node shell/test/passcode-strength.test.mjs: passcodeStrength (ui/passcode.js), the note Settings shows for a new
// passcode (docs/SECURITY.md "Passcode"). Weak ones are the first guesses anyone tries; they are warned once.
import assert from "node:assert/strict";
import { passcodeStrength as s } from "../ui/passcode.js";
const weak = (c, k = "digits") => assert.equal(s(c, k).level, "weak", `${c} should be weak`);
const not = (c, k, lv) => assert.equal(s(c, k).level, lv, `${c} should be ${lv}`);
for (const c of ["1234", "0000", "1111", "4321", "6789", "1212", "7777", "1987", "2024"]) weak(c);
for (const c of ["123456", "654321", "000000", "111111", "121212", "123123", "112233", "456789"]) weak(c);
not("4826", "digits", "ok");
not("482916", "digits", "good");
not("830571", "digits", "good");
for (const c of ["password", "Passw0rd1", "qwerty12", "aaaaaa", "abc123", "iloveyou!"]) weak(c, "text");
not("lake tree", "text", "ok");
not("Tr0mbone:Lake", "text", "good");
not("blue7", "text", "ok");
assert.match(s("482916", "digits").note, /million/);
assert.match(s("4826", "digits").note, /10,000/);
console.log("passcode-strength: all checks passed");
