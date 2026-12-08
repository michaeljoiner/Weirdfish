// Plain-node checks for the voice assistant's pure parts (shell/assistant-intents.mjs): weather questions
// (place and day) and their spoken answers, and what the voice brain and its tasks are told and show.
// Run: node phone-seed/shell/test/assistant.test.mjs   (no framework, no phone needed)
// The older intent cases (timers, alarms, toggles) are in port/assistant/test/intents.test.mjs.

import assert from "node:assert/strict";
import { spoken, sentences, dropUnsaid, dropWakePhrase, startsWithWake, soundsUnfinished, needsSpeech, endKind } from "../assistant-intents.mjs";
import { parse, weatherQuery, weatherSay, normalize, contextLine, toolStatus, brainToolStatus, taskPrompt, taskResultMessage, taskResultNote, wakeHeard, brainFailSay, SITE_SEARCH } from "../assistant-intents.mjs";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split("\n").slice(0, 3).join("\n     ")}`); }
}

// ---- weather: place and day ------------------------------------------------------------

const W = (text) => { const it = parse(text); assert.equal(it?.kind, "weather", `${text} -> ${JSON.stringify(it)}`); return it; };
const cases = [
  ["what's the weather in san francisco california right now", "san francisco california", null],
  ["What's the weather in San Francisco, California right now?", "san francisco california", null],
  ["what's the weather", null, null],
  ["What's the weather like?", null, null],
  ["what's the weather tomorrow", null, "tomorrow"],
  ["weather for tomorrow in paris", "paris", "tomorrow"],
  ["what's the forecast for new york on friday", "new york", "friday"],
  ["will it rain in london this weekend", "london", "weekend"],
  ["how hot is it in phoenix today", "phoenix", "today"],
  ["is it raining in seattle", "seattle", null],
  ["is it going to rain in the afternoon", null, "today"],
  ["what's the weather like in tokyo", "tokyo", null],
  ["what's the weather in new york city tonight", "new york city", "tonight"],
  ["weather in denver", "denver", null],
  ["what's the temperature outside", null, null],
  ["what's the temperature in boston", "boston", null],
  ["what's the weather for the weekend", null, "weekend"],
  ["what's the weather going to be like tomorrow", null, "tomorrow"],
  ["what will the weather be in boston on monday", "boston", "monday"],
  ["hey computer what's the weather here", null, null],
  ["what's today's weather", null, "today"],
  ["weather in st. louis", "st. louis", null],
  ["what's the weather the day after tomorrow in denver", "denver", "after"],
  ["how cold is it going to be tonight", null, "tonight"],
  ["what's the weather in the city of chicago right now please", "chicago", null],
];
for (const [text, place, day] of cases) {
  test(`weather: "${text}" -> ${place} / ${day}`, () => {
    const it = W(text);
    assert.equal(it.place, place);
    assert.equal(it.day, day);
  });
}
test("weather: rain and snow questions are marked", () => {
  assert.equal(W("is it going to rain tomorrow").about, "rain");
  assert.equal(W("will it snow in denver on saturday").about, "snow");
  assert.equal(W("what's the weather").about, null);
});
test("not weather: open the weather app, phone temperature, plain questions", () => {
  assert.deepEqual(parse("open weather"), { kind: "open", name: "weather" });
  assert.equal(parse("what's the cpu temperature"), null);
  assert.equal(parse("why is the sky blue"), null);
  assert.equal(parse("what time is it")?.kind, "time");
  assert.equal(parse("what's the date today")?.kind, "date");
});

// ---- weather: what is said -------------------------------------------------------------

// A forecast like shell/weather.mjs returns: metric, local times, offset in seconds. "Now" is
// Wednesday 2026-10-21 10:00 in the place (UTC-7).
const nowMs = Date.UTC(2026, 9, 21, 17, 0);
const days = ["2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26", "2026-10-27"];
const hourly = { time: [], temperature_2m: [], precipitation_probability: [], weather_code: [] };
for (let h = 10; h < 58; h++) {
  const d = h < 24 ? days[0] : h < 48 ? days[1] : days[2];
  hourly.time.push(`${d}T${String(h % 24).padStart(2, "0")}:00`);
  hourly.temperature_2m.push(h >= 18 && h < 30 ? 8 + (h === 28 ? -2 : 0) : 15);
  hourly.precipitation_probability.push(h === 22 ? 40 : 0);
  hourly.weather_code.push(h === 22 ? 61 : 2);
}
const fc = {
  name: "San Francisco", label: "San Francisco, California", offset: -7 * 3600,
  current: { temperature_2m: 18, weather_code: 2 },
  daily: { time: days, weather_code: [2, 61, 0, 3, 71, 1, 2], temperature_2m_max: [20, 15, 22, 18, 1, 19, 20],
    temperature_2m_min: [10, 9, 11, 12, -3, 10, 10], precipitation_probability_max: [5, 80, 0, 10, 60, 0, 0] },
  hourly,
};
const say = (text, units = "us") => weatherSay(fc, weatherQuery(normalize(text)), units, nowMs);

test("say: now, with the place and today's range", () => {
  assert.equal(say("what's the weather in san francisco"), "It's 64 degrees and partly cloudy in San Francisco, California. Today's high is 68, low 50.");
});
test("say: metric units", () => {
  assert.equal(say("what's the weather", "metric"), "It's 18 degrees and partly cloudy in San Francisco, California. Today's high is 20, low 10.");
});
test("say: tomorrow uses tomorrow's numbers and the rain chance", () => {
  assert.equal(say("what's the weather tomorrow"), "Tomorrow in San Francisco, California: rainy, high 59, low 48. There's a 80 percent chance of rain.");
});
test("say: a weekday name counts from the place's today", () => {
  assert.equal(say("weather on friday"), "Friday in San Francisco, California: clear, high 72, low 52.");
  assert.equal(say("weather on wednesday").startsWith("It's 64 degrees"), true);
});
test("say: tonight from the hourly forecast (18:00 to 06:00)", () => {
  assert.equal(say("what's the weather tonight"), "Tonight in San Francisco, California: rainy, low around 43. There's a 40 percent chance of rain.");
});
test("say: this weekend gives Saturday and Sunday", () => {
  assert.equal(say("weather this weekend"), "This weekend in San Francisco, California: Saturday cloudy, high 64, low 54. Sunday snowy, high 34, low 27, 60 percent chance of rain.");
});
test("say: is it raining now", () => {
  assert.equal(say("is it raining"), "It's not raining in San Francisco, California right now. It's 64 degrees and partly cloudy. Today's high is 68, low 50. No rain is expected.");
});
test("say: will it rain tomorrow", () => {
  assert.match(say("will it rain tomorrow"), /80 percent chance of rain/);
});
test("say: beyond the forecast", () => {
  const short = { ...fc, daily: { ...fc.daily, time: days.slice(0, 2) } };
  assert.equal(weatherSay(short, { day: "saturday" }, "us", nowMs), "I only have the forecast for the next 2 days.");
});

// ---- the voice brain: context line, status lines, task prompts --------------------------

const now = new Date(2026, 9, 21, 23, 52);
const snap = {
  os: { kernel: "7.3.0-rc7-ovaltine+" }, cpu: { tempMaxC: 41.6, skinC: 33.2 }, battery: { percent: 80, status: "Charging" },
  network: { wifi: { on: true, ssid: "Home" }, bluetooth: { on: false } }, audio: { volume: 40, muted: false, media: null },
  display: { brightness: 55 }, modes: { dnd: false, batterySaver: false, flashlight: false, nightLight: true }, apps: { onHomeScreen: true },
};
test("context line: time and the phone's state, compact", () => {
  const l = contextLine(snap, now);
  assert.match(l, /^\(It is Wednesday, October 21, 2026(,| at) 11:52\sPM [^.]*\. Phone: /);
  for (const part of ["kernel 7.3.0-rc7-ovaltine+", "CPU 42 C (case 33 C)", "battery 80% charging", "Wi-Fi Home", "Bluetooth off", "volume 40%",
    "brightness 55%", "Do Not Disturb off", "night light on", "on the home screen"]) assert.ok(l.includes(part), `${part} in ${l}`);
  assert.ok(l.length < 400, `short: ${l.length}`);
});
test("context line: the place is coarse (town, how it was found, how old), never coordinates", () => {
  const gps = contextLine(snap, now, { lat: 12.3456, lon: 65.4321, accuracy_m: 14.4, source: "gps", ageS: 40, name: "Testville", region: "Testland", approx: false, locationOff: false });
  assert.ok(gps.includes("Location: near Testville, Testland (GPS fix, within 14 m, just now)."), gps);
  assert.ok(!/12\.34|65\.43/.test(gps), gps);
  const last = contextLine(null, now, { accuracy_m: 30, source: "last", ageS: 7200, name: "Testville", region: "", approx: true });
  assert.ok(last.includes("roughly Testville (last known GPS fix, within 30 m, 2 h ago)"), last);
  const ip = contextLine(null, now, { accuracy_m: 25000, source: "ip", ageS: 10, name: "Ipton", region: "Testland", approx: true });
  assert.ok(ip.includes("roughly Ipton, Testland (guessed from the internet connection, just now)"), ip);
});
test("context line: Location off is said, with the rough guess labeled; unknown and unasked differ", () => {
  const off = contextLine(null, now, { locationOff: true, source: "ip", name: "Ipton", region: "Testland", approx: true, ageS: 5, accuracy_m: 25000 });
  assert.ok(off.includes("Location is switched off; the internet connection suggests Ipton, Testland, which is only a rough guess."), off);
  assert.ok(contextLine(null, now, { locationOff: true }).includes("Location is switched off."));
  assert.ok(contextLine(null, now, null).includes("Location: not known yet."));
  assert.ok(!contextLine(null, now).includes("Location"));
});
test("context line: the CPU figure is the sensors' median, not the hotspot", () => {
  const l = contextLine({ ...snap, cpu: { tempC: 40.4, tempMaxC: 84, skinC: 33.2 } }, now);
  assert.ok(l.includes("CPU 40 C (case 33 C)") && !l.includes("84"), l);
});
test("context line: no snapshot gives the time only, a partial one what it has", () => {
  assert.match(contextLine(null, now), /^\(It is [^)]*\.\)$/);
  const l = contextLine({ battery: { percent: 15, status: "Discharging" }, network: { wifi: { on: false } }, cpu: { tempMaxC: null } }, now);
  assert.ok(l.includes("battery 15% discharging") && l.includes("Wi-Fi off") && !l.includes("CPU"), l);
});
test("context line: the battery's time estimate, so no tool call is needed for it", () => {
  const charging = contextLine({ battery: { percent: 45, status: "Charging", charging: true, minutesToFull: 156, minutesToEmpty: null } }, now);
  assert.ok(charging.includes("battery 45% charging, full in about 2 h 36 min"), charging);
  const draining = contextLine({ battery: { percent: 60, status: "Discharging", charging: false, minutesToFull: null, minutesToEmpty: 540 } }, now);
  assert.ok(draining.includes("battery 60% discharging, about 9 h left"), draining);
  const short = contextLine({ battery: { percent: 5, status: "Discharging", charging: false, minutesToEmpty: 42 } }, now);
  assert.ok(short.includes("about 42 min left"), short);
  const unknown = contextLine({ battery: { percent: 80, status: "Full", charging: false, minutesToEmpty: null } }, now);
  assert.ok(unknown.includes("battery 80% full)") || unknown.includes("battery 80% full,") || unknown.includes("battery 80% full."), unknown);
});
test("context line: the open apps, so 'which apps are open' needs no tool call", () => {
  const none = contextLine({ apps: { onHomeScreen: true, windows: [], background: [] } }, now);
  assert.ok(none.includes("on the home screen, no apps open, none in the background"), none);
  const some = contextLine({ apps: { onHomeScreen: false, foreground: "Firefox", windows: [{ name: "Firefox" }, { name: "Files" }], background: [{ name: "Steam" }, { name: "Files" }] } }, now);
  assert.ok(some.includes("Firefox in front, open apps (background ones included): Firefox, Files, Steam"), some);
  const many = contextLine({ apps: { onHomeScreen: true, windows: "abcdefgh".split("").map((c) => ({ name: "App " + c })), background: [] } }, now);
  assert.ok(many.includes("open apps (background ones included): App a, App b, App c, App d, App e, App f and 2 more"), many);
  assert.ok(!contextLine({ apps: { onHomeScreen: true } }, now).includes("open apps"), "no lists, no claim");
});
test("a request to make something goes to the brain, whatever its topic", () => {
  for (const t of ["Create a weather widget and add it to the home page.", "Make me a timer app.", "Build a battery widget",
    "Create a Tron style live wallpaper, add it as a new system option, and set it as the active live wallpaper.",
    "Make a pong game and add it as an app on my home screen.", "Add a weather card to my home screen", "Install htop",
    "Write a script that turns on the flashlight", "Set up a weather alert"]) assert.equal(parse(t), null, t);
  assert.equal(parse("make it brighter")?.kind, "level");
  assert.equal(parse("make the screen dimmer")?.kind, "level");
  assert.equal(parse("add a timer for five minutes")?.kind, "timer");
  assert.equal(parse("what's the weather tomorrow")?.kind, "weather");
  assert.equal(parse("turn on the flashlight")?.kind, "toggle");
});
test("tool status: what an agent is doing, in words", () => {
  assert.equal(toolStatus("bash", "uname -r"), "Running uname -r");
  assert.equal(toolStatus("write", "/home/user/phone/apps/pingpong/index.html"), "Writing apps/pingpong/index.html");
  assert.equal(toolStatus("edit", "/home/user/notes.txt"), "Editing ~/notes.txt");
  assert.equal(toolStatus("todowrite", "[...]"), "Planning the steps");
  assert.equal(toolStatus("bash", ""), "Running a command");
  assert.equal(toolStatus("glob", "**/*.css"), "Looking through **/*.css");
});
test("brain failures: each kind has its own sentence, with no em dash; unknown ones a plain apology", () => {
  const seen = new Set();
  for (const c of ["auth", "offline", "timeout", "not-started"]) { const t = brainFailSay(c); assert.ok(!seen.has(t) && !/\u2014/.test(t), c); seen.add(t); }
  assert.match(brainFailSay("auth"), /Settings, Agents/);
  assert.match(brainFailSay("exit"), /^Sorry/);
  assert.equal(brainFailSay(undefined), brainFailSay("exit"));
});

test("brain tool status: MCP tool names to overlay words", () => {
  assert.equal(brainToolStatus("phone_device_status"), "Checking the phone");
  assert.equal(brainToolStatus("phone_phone_task"), "Starting the task");
  assert.equal(brainToolStatus("websearch"), "Searching the web");
  assert.equal(brainToolStatus("phone_something_new"), "Working");
});
test("task prompt and result message", () => {
  const p = taskPrompt("  make me a ping pong game ");
  assert.ok(p.includes('"make me a ping pong game"') && /one short plain sentence/.test(p));
  assert.ok(p.includes("app-check apps/<id> --render") && /within a few minutes/.test(p) && /locked/.test(p), p);   // #59: a finish point
  const done = taskResultMessage({ request: "make me a ping pong game", state: "done", reply: "I built **Ping Pong** in `apps/pingpong`." });
  assert.ok(done.startsWith("[Task result]") && done.includes("I built Ping Pong in apps/pingpong.") && /one short sentence/.test(done), done);
  const err = taskResultMessage({ request: "x y z", state: "error", error: "stopped", reply: "" });
  assert.ok(err.includes("failed (stopped)"), err);
});
test("task result note: background only, no instruction to answer (#49)", () => {
  const n = taskResultNote({ request: "write hello into a note", state: "done", reply: "A new note titled **hello** is saved." }, "It was shown in the search sheet");
  assert.ok(n.startsWith("[Background, already told]") && n.includes("A new note titled hello is saved.") && n.includes("shown in the search sheet"), n);
  assert.ok(!/tell the owner/i.test(n) && /do not repeat/i.test(n), n);
  const e = taskResultNote({ request: "x", state: "error", error: "boom", reply: "" });
  assert.ok(e.includes("failed (boom)") && e.includes("It was shown to the owner"), e);
});
test("sentences: version numbers and decimals do not end a sentence", () => {
  assert.deepEqual(sentences("The phone runs kernel 7.3.0-rc7-ovaltine+, and the CPU is at 41.5 C. That is cool! Fine?"),
    ["The phone runs kernel 7.3.0-rc7-ovaltine+, and the CPU is at 41.5 C.", "That is cool!", "Fine?"]);
  assert.deepEqual(sentences("It is 3.", false), []);                    // still streaming: may be 3.5
  assert.deepEqual(sentences("One. Two is com", false), ["One."]);
  assert.equal(spoken("Kernel 7.3.0-rc7. CPU 40 C.").text, "Kernel 7.3.0-rc7. CPU 40 C.");
});
test("before a tool call the unspoken text is dropped, spoken sentences stay", () => {
  assert.deepEqual(dropUnsaid("This is an open-ended change, so I'll hand it to a task.", 0), { keep: "", dropped: "This is an open-ended change, so I'll hand it to a task." });
  assert.deepEqual(dropUnsaid("Sure. Let me look at the phone first", 1), { keep: "Sure. ", dropped: "Let me look at the phone first" });
  assert.deepEqual(dropUnsaid("", 0), { keep: "", dropped: "" });
});
test("level: long requests and screen mentions are not brightness commands (11-07 live run)", () => {
  for (const q of ["Open YouTube and read me the titles of the first twenty videos on the home feed, scrolling down one screen at a time.",
    "scroll down the screen", "take a screenshot of the screen", "read what's on the screen", "lock the screen",
    "open settings and turn the volume down on the sound page then read me the battery level please"]) assert.equal(parse(q)?.kind === "level" ? parse(q) : null, null, q);
  assert.deepEqual(parse("make the screen darker"), { kind: "level", what: "brightness", step: -15 });
  assert.deepEqual(parse("screen brightness to 40"), { kind: "level", what: "brightness", value: 40 });
  assert.deepEqual(parse("turn the brightness down"), { kind: "level", what: "brightness", step: -15 });
  assert.deepEqual(parse("set the volume to a quarter"), parse("set the volume to a quarter"));   // no crash; "a" is not 1
  assert.notDeepEqual(parse("turn the volume up a bit at a time"), { kind: "level", what: "volume", value: 1 });
  // whole commands only (Coordinator, 11-07): a level phrase inside a longer task is not a command
  for (const q of ["scroll down one screen at a time", "scroll down the page until the volume slider shows",
    "open youtube and turn the volume down", "turn the brightness down and then open settings", "why does the volume go up by itself",
    "read me the brightness setting", "find a video about how to turn the volume up"]) assert.equal(parse(q)?.kind === "level" ? q : null, null, q);
  for (const [q, want] of [["turn brightness down", { kind: "level", what: "brightness", step: -15 }],
    ["please turn the volume up a bit", { kind: "level", what: "volume", step: 15 }],
    ["turn up the volume", { kind: "level", what: "volume", step: 15 }],
    ["volume to 30 percent", { kind: "level", what: "volume", value: 30 }],
    ["brightness 70", { kind: "level", what: "brightness", value: 70 }],
    ["lower the volume", { kind: "level", what: "volume", step: -15 }],
    ["can you make it louder", { kind: "level", what: "volume", step: 15 }],
    ["set the brightness to maximum", { kind: "level", what: "brightness", value: 100 }]]) assert.deepEqual(parse(q), want, q);
});

test("wake pre-roll: the wake phrase comes off the start only", () => {
  const H = "Hey Computer";
  assert.equal(dropWakePhrase("Computer, what is the weather in Denver?", H), "what is the weather in Denver?");
  assert.equal(dropWakePhrase("hey computer whats the time", H), "whats the time");
  assert.equal(dropWakePhrase("Hey, computer. Set a timer for 5 minutes.", H), "Set a timer for 5 minutes.");
  assert.equal(dropWakePhrase("computers are great", H), "computers are great");
  assert.equal(dropWakePhrase("What time is it", H), "What time is it");
  assert.equal(dropWakePhrase("is my computer on", H), "is my computer on");
  assert.equal(dropWakePhrase("Ovaltine, open the camera", "Hey Ovaltine"), "open the camera");
  assert.equal(dropWakePhrase("Computer", H), "");
  assert.equal(dropWakePhrase("Pay computer, set a timer for 10 minutes.", H), "set a timer for 10 minutes.");   // whisper's "Hey"
  assert.equal(dropWakePhrase("Hay computer what's the battery level?", H), "what's the battery level?");
  assert.equal(dropWakePhrase("Hey computer, my computer is slow", H), "my computer is slow");      // only the first one
});

test("talk less: actions end in a chime; questions, questions back and failures are spoken", () => {
  const quiet = [["change my wallpaper to the liquid metal live wallpaper", "On it, switching your wallpaper to the liquid metal live wallpaper."],
    ["go to the home screen now", "You're back on the home screen."],
    ["open settings and change my wallpaper to the fish", "Settings is open. Your wallpaper is now set to the iPhone Clownfish (2007)."],
    ["Open YouTube, search for cats and open the first video.", "The first cat video is playing."]];
  for (const [q, a] of quiet) assert.equal(needsSpeech(q, a), false, q);
  const spoken = [["what's the weather tomorrow?", "Sunny, 72."], ["Open Hacker News and read a few stories.", "The top stories are A, B and C."],
    ["open the browser", "The browser is open. What would you like me to look up?"],
    ["change my wallpaper", "I couldn't change the lock screen wallpaper: the sign-in timed out."],
    ["tell me how tall the Eiffel Tower is", "It is 330 metres tall."], ["how many items are in Documents", "One."]];
  for (const [q, a] of spoken) assert.equal(needsSpeech(q, a), true, q);
});

test("endpointing: words that stop on a filler or a joining word wait for the rest", () => {
  for (const t of ["open YouTube and", "set a timer for", "um", "search for cats, um", "Look up the weather in Denver and then",
    "send it to", "what is the", "open the app,"]) assert.equal(soundsUnfinished(t), true, t);
  for (const t of ["open YouTube", "set a timer for ten minutes", "what's the weather?", "turn on the flashlight",
    "play the first one", "Brandon", ""]) assert.equal(soundsUnfinished(t), false, t);
});

test("a follow-up that starts with the wake phrase is a new request (each hey computer starts fresh)", () => {
  const H = "Hey Computer";
  for (const t of ["Hey computer, what did I just ask?", "hey computer what time is it", "Pay computer, set a timer", "Hay computer.",
    "Computer, open the camera", "computer. what's the weather", "Okay computer, stop"]) assert.equal(startsWithWake(t, H), true, t);
  for (const t of ["the computer is slow", "my computer is on", "computers are great", "And tomorrow?", "what about Saturday",
    "computer science is fun", ""]) assert.equal(startsWithWake(t, H), false, t);
  assert.equal(startsWithWake("Ovaltine, open the camera", "Hey Ovaltine"), true);
});

test("timers and alarms: whole commands only (11-07)", () => {
  for (const q of ["search the web for the best alarm clock app for 7 am", "open youtube and find a video on how to cancel timers on an iphone",
    "read me my notes about the timer for 10 minutes", "look up how to set an alarm at 6 30", "open the clock app and show me the timers"])
    assert.equal(["timer", "timer-cancel", "alarm", "incomplete"].includes(parse(q)?.kind) ? q : null, null, q);
  assert.deepEqual(parse("set a timer for 5 minutes"), { kind: "timer", seconds: 300 });
  assert.deepEqual(parse("five minute timer"), { kind: "timer", seconds: 300 });
  assert.equal(parse("cancel all timers")?.kind, "timer-cancel");
  assert.equal(parse("stop the timer")?.kind, "timer-cancel");
  assert.equal(parse("set a timer")?.kind, "incomplete");
  assert.deepEqual(parse("set an alarm for 7 am"), { kind: "alarm", time: "07:00", label: "Alarm" });
  assert.equal(parse("wake me up at 6")?.kind, "alarm");
  assert.equal(parse("set an alarm")?.kind, "incomplete");
});

test("level floor and no regex blow-up (passcode's review, 11-07)", () => {
  assert.deepEqual(parse("set the brightness to zero"), { kind: "level", what: "brightness", value: 1 });
  assert.deepEqual(parse("set the brightness to 0"), { kind: "level", what: "brightness", value: 1 });
  assert.deepEqual(parse("set the volume to zero"), { kind: "level", what: "volume", value: 0 });
  for (const q of ["set a timer for " + "1".repeat(48) + " x", "set an alarm for " + "1 ".repeat(40) + "x", "turn the volume to " + "9".repeat(60) + " x",
    "increase the volume by " + "5".repeat(60) + " x", "wake me up " + "7".repeat(60) + " x"]) {
    const t0 = performance.now(); parse(q); const ms = performance.now() - t0;
    assert.ok(ms < 50, `${ms.toFixed(1)} ms for ${q.slice(0, 40)}...`);
  }
});

test("toggles: whole commands only, never a phrase inside a longer task (11-07)", () => {
  for (const q of ["tap on bluetooth in settings", "open settings and check if wifi is on", "open youtube and play a video about turning the flashlight on",
    "read me the wifi settings page and turn nothing off", "search the web for why my bluetooth turns off by itself",
    "open settings, go to the Bluetooth page, then open the Display page"]) assert.equal(parse(q)?.kind === "toggle" ? q : null, null, q);
  for (const [q, want] of [["turn on wifi", { kind: "toggle", what: "wifi", on: true }], ["turn the flashlight off", { kind: "toggle", what: "flashlight", on: false }],
    ["bluetooth off please", { kind: "toggle", what: "bluetooth", on: false }], ["disable bluetooth", { kind: "toggle", what: "bluetooth", on: false }],
    ["turn do not disturb mode on", { kind: "toggle", what: "dnd", on: true }], ["switch off the torch", { kind: "toggle", what: "flashlight", on: false }]])
    assert.deepEqual(parse(q), want, q);
});

test("battery: the level is local, other battery questions go to the brain", () => {
  for (const q of ["what's the battery level", "battery", "how much battery is left", "how much battery do i have", "what's my battery at", "battery percentage", "what is the battery status"]) assert.equal(parse(q)?.kind, "battery", q);
  for (const q of ["how long will my battery last", "what's draining my battery", "turn on battery saver", "is the battery healthy"]) assert.notEqual(parse(q)?.kind, "battery", q);
});
test("questions are never actions: they go to the brain", () => {
  for (const q of ["is bluetooth on", "is the flashlight on", "is wifi off", "what alarms do i have", "is there a timer running", "how long is left on my timer",
    "what's the volume", "is do not disturb on", "are notifications muted", "can the screen get brighter"]) assert.equal(parse(q), null, q);
  assert.deepEqual(parse("bluetooth on"), { kind: "toggle", what: "bluetooth", on: true });
  assert.deepEqual(parse("can you turn the flashlight on"), { kind: "toggle", what: "flashlight", on: true });   // a polite command
  assert.equal(parse("what time is it")?.kind, "time");
});
test("no keyword routing left: questions about the phone are not parsed locally", () => {
  for (const q of ["what kernel is this phone running and how hot is the cpu right now", "make me a ping pong game", "why is my phone so slow",
    "what apps do i have installed", "how far away is the moon"]) assert.equal(parse(q), null, q);
});
test("fast path stays for unambiguous commands", () => {
  assert.deepEqual(parse("turn on do not disturb"), { kind: "toggle", what: "dnd", on: true });
  assert.deepEqual(parse("set a timer for 5 minutes"), { kind: "timer", seconds: 300 });
  assert.equal(parse("undo that last change")?.kind, "undo");
  for (const q of ["undo anyway", "yes, undo it anyway", "do it anyway", "force undo", "undo that anyway"]) assert.equal(parse(q)?.kind, "undo-force", q);
  assert.equal(parse("undo")?.kind, "undo");
  assert.equal(parse("what's the weather in san francisco")?.kind, "weather");
});

test("wake word second check: rejects known confusables only, never silence", () => {
  for (const [p, t, ok] of [["hey_computer", "Hey computer", true], ["hey_computer", "pay computer", true], ["hey_computer", "Hey computers", true],
    ["hey_computer", "", true], ["hey_computer", "Okay computer", false], ["hey_computer", "OK computer", false], ["hey_computer", "Hey commuter", false],
    ["hey_computer", "How are you computing?", false], ["hey_computer", "Hey, come pick her up.", false],
    ["hey_ovaltine", "Hey Ovaltine", true], ["hey_ovaltine", "hey all of time", false], ["hey_phone", "Hey phone", true]]) {
    assert.equal(wakeHeard(p, t), ok, `${p} "${t}"`);
  }
});

test("weather asked through the web or the browser goes to the agent, not the forecast (bench #102)", () => {
  assert.equal(parse("open the browser and search the web for: weather in Tokyo"), null);
  assert.equal(parse("google the weather in Paris"), null);
  assert.equal(parse("what's the weather in Tokyo")?.kind, "weather");
  assert.equal(parse("weather tomorrow")?.kind, "weather");
});

test("end of speech: a known command ending on on/that/like is done (board #141 item 3)", () => {
  const Q = new Set(["time", "date", "battery", "timer", "timer-cancel", "toggle", "level", "mute", "open", "stop"]);
  const k = (t) => endKind(t, parse(t), Q);
  assert.equal(k("Turn the flashlight on"), "quick");
  assert.equal(k("turn the flashlight off"), "quick");
  assert.equal(k("undo that"), "normal");
  assert.equal(k("what's the weather like"), "normal");
  assert.equal(k("open settings"), "quick");
  // still going: a joiner, a preposition that wants more, a filler
  assert.equal(k("open settings and"), "hold");
  assert.equal(k("what's the weather in"), "hold");
  assert.equal(k("set a timer for"), "hold");
  assert.equal(k("set a timer for, um,"), "hold");
  assert.equal(k("I want to look at the"), "hold");
  // not a command: as before
  assert.equal(k("tell me a story about a dog and"), "hold");
  assert.equal(k("tell me a story about a dog"), "normal");
});

test("a question is spoken, an order is not (board #141 item 8)", () => {
  for (const q of ["do a search for cats on YouTube", "open youtube", "can you open settings"]) assert.equal(needsSpeech(q, "Done."), false, q);
  for (const q of ["do I have any alarms", "is there a timer running", "are you there", "does the door app work", "check my battery", "what time is it", "can you tell me the time"]) assert.equal(needsSpeech(q, "Done."), true, q);
});
test("site search (#57): the site's results page, not the brain", () => {
  const y = parse("search youtube for lofi beats");
  assert.deepEqual(y, { kind: "websearch", site: "youtube", name: "YouTube", q: "lofi beats", url: "https://m.youtube.com/results?search_query=lofi+beats" });
  assert.equal(parse("Search YouTube for lofi beats.").url, y.url);
  assert.equal(parse("hey phone, can you search on you tube for lofi beats").url, y.url);
  assert.equal(parse("look up octopus on wikipedia").url, "https://en.m.wikipedia.org/w/index.php?search=octopus");
  assert.equal(parse("find usb c cables on amazon").url, "https://www.amazon.com/s?k=usb+c+cables");
  assert.equal(parse("youtube search cat videos").q, "cat videos");
  assert.equal(parse("search reddit for best tents").site, "reddit");
  for (const t of ["search youtube for lofi beats and play the first one", "search youtube for cats then subscribe",
    "search the web for the weather in tokyo", "search for lofi beats", "open youtube", "what is on youtube"]) {
    assert.notEqual(parse(t)?.kind, "websearch", t);
  }
  assert.equal(parse("search the web for the weather in tokyo"), null);   // the brain's websearch, as before (bench #102)
  for (const u of Object.values(SITE_SEARCH)) assert.match(u.url, /^https:\/\//);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
