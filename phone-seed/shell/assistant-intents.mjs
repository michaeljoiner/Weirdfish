// Local intents for the voice assistant (shell/assistant.mjs): turn a transcript into a device
// action without asking an agent. Pure functions, no I/O, so they run in a unit test on the Mac
// (port/assistant/test/intents.test.mjs). parse(text) -> {kind, ...} or null (null = ask the agent).
//
// Kinds: time, date, battery, weather, timer {seconds}, timer-cancel, alarm {time "HH:MM", label},
// toggle {what: flashlight|wifi|bluetooth|dnd, on}, level {what: brightness|volume, value|step},
// mute {on}, open {name}, call {number} or {name}, stop, mods {act: stock|unstock|on|off|list|why, name?} (#285).

const SMALL = {
  zero: 0, oh: 0, a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19, couple: 2, few: 3,
};
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

// "twenty five" -> 25, "a hundred" -> 100, "90" -> 90, "one and a half" -> 1.5. Returns
// {value, used} where used is the number of words consumed, or null.
export function readNumber(words, i = 0) {
  let n = 0, used = 0, any = false;
  for (let k = i; k < words.length; k++) {
    const w = words[k];
    if (/^\d+(\.\d+)?$/.test(w)) { if (any) break; n = Number(w); any = true; used = k - i + 1; continue; }
    if (w in SMALL) { if (any && n % 10 === 0 && n >= 20 && SMALL[w] < 10) { n += SMALL[w]; used = k - i + 1; continue; } if (any) break; n = SMALL[w]; any = true; used = k - i + 1; continue; }
    if (w in TENS) { if (any) break; n = TENS[w]; any = true; used = k - i + 1; continue; }
    if (w === "hundred" && any) { n *= 100; used = k - i + 1; continue; }
    if (w === "half" && !any) { n = 0.5; any = true; used = k - i + 1; continue; }
    if (w === "and" && any && words[k + 1] === "a" && words[k + 2] === "half") { n += 0.5; used = k - i + 3; k += 2; continue; }
    break;
  }
  return any ? { value: n, used } : null;
}

const UNIT = { second: 1, seconds: 1, sec: 1, secs: 1, s: 1, minute: 60, minutes: 60, min: 60, mins: 60, m: 60, hour: 3600, hours: 3600, hr: 3600, hrs: 3600, h: 3600 };

// "5 minutes", "an hour and a half", "1 hour 20 minutes", "ninety seconds", "half an hour".
export function readDuration(text) {
  let lastUnit = 60;
  const words = text.replace(/(\d)([a-z])/g, "$1 $2").split(/[\s-]+/).filter(Boolean);
  let total = 0, found = false;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "half" && (words[i + 1] === "an" || words[i + 1] === "a") && UNIT[words[i + 2]]) {
      total += UNIT[words[i + 2]] / 2; found = true; i += 2; continue;
    }
    const num = readNumber(words, i);
    if (!num) {
      if (found && words[i] === "and" && words[i + 1] === "a" && words[i + 2] === "half") { total += lastUnit / 2; i += 2; }
      continue;
    }
    const u = UNIT[words[i + num.used]];
    if (!u) continue;
    total += num.value * u; found = true; lastUnit = u;
    i += num.used;
  }
  return found && total > 0 ? Math.round(total) : null;
}

// "7", "7 30", "7:30 am", "seven thirty pm", "six in the morning", "noon", "half past six".
export function readClock(text, now = new Date()) {
  let t = text.replace(/\./g, "").replace(/\b(a m|am)\b/g, "am").replace(/\b(p m|pm)\b/g, "pm");
  if (/\bnoon\b/.test(t)) return "12:00";
  if (/\bmidnight\b/.test(t)) return "00:00";
  let h = null, m = 0;
  let mt = /\b(\d{1,2}):(\d{2})\b/.exec(t) || /\b(\d{1,2}) (\d{2})\b/.exec(t);
  if (mt) { h = +mt[1]; m = +mt[2]; }
  else if ((mt = /\b(\d{3,4})\b/.exec(t)) && !/\d{1,2}:\d{2}/.test(t)) { const v = mt[1].padStart(4, "0"); h = +v.slice(0, 2); m = +v.slice(2); }
  else {
    const words = t.split(/[\s-]+/).filter(Boolean);
    const half = words.indexOf("half"), quarter = words.indexOf("quarter");
    for (let i = 0; i < words.length; i++) {
      const n = readNumber(words, i);
      if (!n || n.value < 0 || n.value > 23 || words[i] === "a" || words[i] === "an") continue;
      // "seven thirty": the hour reads one number, the minutes the next
      const first = readNumber(words.slice(i, i + 1), 0);
      h = first ? first.value : n.value;
      const rest = readNumber(words, i + 1);
      if (first && rest && rest.value < 60) m = rest.value;
      else if (!first) h = n.value;
      break;
    }
    if (h != null && half >= 0 && words[half + 1] === "past") m = 30;
    if (h != null && quarter >= 0 && words[quarter + 1] === "past") m = 15;
    if (h != null && quarter >= 0 && words[quarter + 1] === "to") { h = (h + 23) % 24; m = 45; }
  }
  if (h == null || h > 23 || m > 59) return null;
  const pm = /\bpm\b|\b(evening|tonight|afternoon)\b/.test(t), am = /\bam\b|\bmorning\b/.test(t);
  if (pm && h < 12) h += 12;
  else if (am && h === 12) h = 0;
  else if (!pm && !am && h <= 12) {
    // No am or pm: the next time that clock reading comes round (7 at 15:00 means 19:00).
    const cur = now.getHours() * 60 + now.getMinutes();
    if (h === 12) h = 12;
    else if (h * 60 + m <= cur && (h + 12) * 60 + m > cur) h += 12;
  }
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const BUILD_RE = /^(create|build|write|design|code|program|generate|develop|install|set ?up|make (me |us )?(a|an|another|some|my own)\b|add (a|an|the|some|another) (?!timer|alarm|reminder))/;

// "search youtube for lofi beats", "look up octopus on wikipedia", "youtube search cat videos" (#57): open the site's
// own results page at once, no agent. The brain once took 77 s of taps on m.youtube.com and ended on a wrong video.
// https only; the query is URL-encoded. "search the web for ..." stays the brain's (it answers from a web search).
export const SITE_SEARCH = {
  youtube: { name: "YouTube", url: "https://m.youtube.com/results?search_query=" },
  google: { name: "Google", url: "https://www.google.com/search?q=" },
  wikipedia: { name: "Wikipedia", url: "https://en.m.wikipedia.org/w/index.php?search=" },
  amazon: { name: "Amazon", url: "https://www.amazon.com/s?k=" },
  reddit: { name: "Reddit", url: "https://www.reddit.com/search/?q=" },
  duckduckgo: { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
};
const SITE_ALT = "youtube|you tube|google|wikipedia|amazon|reddit|duckduckgo|duck duck go";
const SITE_TAIL = "(?: app| website| site| dot com|\\.com)?";
const SEARCH_RES = [
  new RegExp(`^(?:search|look up|look for|find)(?: on| in)? (?:the )?(${SITE_ALT})${SITE_TAIL} for (.+)$`),
  new RegExp(`^(?:search(?: for)?|look up|look for|find) (.+?) (?:on|in) (?:the )?(${SITE_ALT})${SITE_TAIL}$`),
  new RegExp(`^(${SITE_ALT}) search(?: for)? (.+)$`),
];
export function siteSearch(t) {
  for (let i = 0; i < SEARCH_RES.length; i++) {
    const m = SEARCH_RES[i].exec(t);
    if (!m) continue;
    let [site, q] = i === 1 ? [m[2], m[1]] : [m[1], m[2]];
    site = site.replace(/ /g, "");   // "you tube", "duck duck go"
    q = q.replace(/^(?:videos? (?:of|about) )?/, "").replace(/ please$/, "").replace(/^["']+|["'.]+$/g, "").trim();
    // several steps ("... and play the first one") or a sentence, not a query: the brain's
    if (!q || q.split(" ").length > 12 || /\b(and then|then|and (play|open|tap|click|subscribe|watch|buy|order|send))\b/.test(q)) return null;
    const s = SITE_SEARCH[site];
    if (!s) return null;
    return { kind: "websearch", site, name: s.name, q, url: s.url + encodeURIComponent(q).replace(/%20/g, "+") };
  }
  return null;
}
const QUESTION = /^(is|are|was|were|am|does|do|did|has|have|had|can|could|will|would|should|shall|may|might|what|what's|whats|why|how|how's|when|where|which|who|whose|whom|whether|if)\b/;
const onOff = (t) => (/\b(off|disable|deactivate|stop)\b/.test(t) ? false : /\b(on|enable|activate|start)\b/.test(t) ? true : null);

// "five five five one two one two", "555 1212", "plus one 415 ..." -> "5551212" (digits only, + kept), else null.
const DIGIT = { zero: "0", oh: "0", o: "0", one: "1", two: "2", to: "2", too: "2", three: "3", four: "4", for: "4", five: "5",
  six: "6", seven: "7", eight: "8", ate: "8", nine: "9" };
export function spokenNumber(text) {
  let out = "";
  for (const w of String(text || "").replace(/[().-]/g, " ").split(/\s+/).filter(Boolean)) {
    if (/^\+?\d+$/.test(w)) out += w;
    else if (w === "plus" && !out) out = "+";
    else if (w in DIGIT) out += DIGIT[w];
    else if (w === "double" || w === "triple") return null;      // "double five": rare, the brain can ask
    else return null;
  }
  const n = out.replace(/^\+/, "");
  return n.length >= 3 && n.length <= 15 ? out : null;
}

export function normalize(text) {
  return String(text || "").toLowerCase()
    .replace(/wi-?fi|wi fi|wifi/g, "wifi")
    .replace(/blue tooth/g, "bluetooth")
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9:%' .-]+/g, " ")
    .replace(/\s+/g, " ").trim()
    .replace(/^(hey |ok |okay )?(ovaltine|computer|phone|agent)[ ,.]*/, "")
    .replace(/^(please |can you |could you |would you |will you |i want you to |i'd like you to )+/, "")
    .replace(/[ .]+$/, "").replace(/ please$/, "");
}

// A brightness or volume command, start to end, after the polite parts ("please", "can you", "a bit") are taken off.
const LV_SUBJ = "(?:(?:the|my) )?(?:(?:screen|display|phone|media|ringer|sound) )?(?:brightness|volume|screen|display|sound)";
const LV_TO = "(?:to|at) [a-z0-9]+(?: [a-z0-9]+){0,3}(?: ?%| percent)?";
const LV_DIR = `(?:up|down|higher|lower|brighter|dimmer|darker|lighter|louder|quieter|softer|max(?:imum)?|min(?:imum)?|full|lowest|all the way (?:up|down)|${LV_TO})`;
const LV_VERB = "(?:turn|set|put|change|make|bring|adjust|crank|pump)";
const LEVEL_CMD = new RegExp([
  `^(?:${LV_VERB} )?(?:${LV_SUBJ}|it) ${LV_DIR}$`,                                     // turn the volume down, make it brighter
  `^(?:${LV_VERB} )?(?:up|down) (?:${LV_SUBJ})$`,                                       // turn up the volume
  `^(?:increase|decrease|raise|lower|reduce|boost|maximize|minimize) ${LV_SUBJ}(?: (?:${LV_TO}|by [a-z0-9]+(?: [a-z0-9]+){0,2}(?: ?%| percent)?))?$`,
  `^${LV_SUBJ} [0-9]{1,3}(?: ?%| percent)?$`,                                           // brightness 40
  `^(?:brighter|dimmer|darker|louder|quieter|softer)$`,
  `^(?:dim|brighten) ${LV_SUBJ}$`,                                                      // dim the screen
].join("|"));
// A switch command, start to end: "turn on the flashlight", "wifi off", "disable bluetooth", "turn do not disturb on".
const TG_SUBJ = "(?:(?:the|my) )?(?:flash ?light|torch|wifi|bluetooth|do not disturb|don't disturb|dnd|quiet mode|focus mode)(?: mode)?";
const TOGGLE_CMD = new RegExp([
  `^(?:(?:turn|switch|put|set) )?${TG_SUBJ} (?:on|off)$`,
  `^(?:turn|switch) (?:on|off) ${TG_SUBJ}$`,
  `^(?:enable|disable|activate|deactivate|start|stop) ${TG_SUBJ}$`,
].join("|"));
const DURW = "(?:[0-9]+|a|an|and|half|quarter|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|forty-five|fifty|sixty|ninety|hundred|minutes?|mins?|seconds?|secs?|hours?|hrs?)";
const TIMER_CMD = new RegExp([
  `^(?:(?:set|start|make|create|add|begin|give me|put on) )?(?:(?:a|an|the|me a) )?(?:${DURW}[ -]){0,6}timer(?: (?:for|of)(?: ${DURW}(?:[ -]${DURW}){0,7})?)?$`,
  `^(?:cancel|stop|delete|remove|clear|end|turn off|kill) (?:(?:all|my|the|of|these|those) )*timers?$`,
  `^timers? off$`,
].join("|"));
const ALARM_CMD = new RegExp([
  `^(?:(?:set|make|create|add|put) )?(?:(?:an|a|the|my) )?alarm(?: (?:for|at|to) [a-z0-9:.']+(?: [a-z0-9:.']+){0,5})?$`,
  `^wake me(?: up)?(?: (?:at|by|in|for))? [a-z0-9:.']+(?: [a-z0-9:.']+){0,5}$`,
].join("|"));
const levelCore = (t) => t.replace(/^((please|hey|can you|could you|would you|will you) )+/, "").replace(/( (please|for me|now|a bit|a little|a lot|some|thanks))+$/, "").trim();

export function parse(raw, now = new Date()) {
  const t = normalize(raw);
  if (!t) return null;
  if (/^(stop|cancel|never ?mind|nothing|forget it|that's all|no thanks?)$/.test(t)) return { kind: "stop" };
  // "undo anyway" after a refused undo (later changes touched the same files), as Settings, History's "Undo anyway"
  if (/^((yes|ok|okay|yeah),? )?(undo|revert|do) it anyway$|^((yes|ok|okay|yeah),? )?(undo|revert)( that)? anyway$|^(force (the )?undo|undo (it )?(regardless|anyway))$/.test(t)) return { kind: "undo-force" };
  if (/^(undo|revert|roll back|rollback|put back|change back)( (that|it|this|the|your|my))?( (last|latest))?( (change|edit|thing))?( you (just )?(did|made))?( back)?$|^(go back|change it back|put it back)( to (how|the way) it was)?$/.test(t)) return { kind: "undo" };
  // A request to make something is for the brain whatever it is about: "create a weather widget and add it to the
  // home page" was answered with the forecast (2026-10-22). "make it brighter" and "add a timer for ..." stay commands.
  if (BUILD_RE.test(t)) return null;
  const ss = siteSearch(t);
  if (ss) return ss;
  // weather first: "what's today's weather" is not the date
  // "search the web for the weather in Tokyo", "look it up in the browser": the owner asked for the web, so the agent
  // does it (bench #102, 2026-11-07: answered from the forecast in 1.7 s and never opened the browser)
  if (WEATHER_RE.test(t) && !/^(open|launch|start|show( me)?) (the )?weather( app)?$/.test(t) && !/\b(cpu|phone|battery|processor|device|chip) temperature\b/.test(t) &&
      !/\b(browser|the web|web search|search online|online|google|chrome|youtube|wikipedia|website)\b/.test(t))
    return { kind: "weather", ...weatherQuery(t) };
  if (/\b(what('s| is) the time|what time is it|tell me the time|current time)\b|^time$/.test(t)) return { kind: "time" };
  if (/\b(what('s| is) (the date|today's date|today)|what day is (it|today)|what's the day)\b/.test(t)) return { kind: "date" };
  // The level only: "how long will my battery last" or "what's draining my battery" is for the brain.
  if (/^(what('s| is) )?(the |my )?(battery|battery (level|percentage|percent|status|charge))( level)?$|^how much (battery|charge)( (is|do i have))?( left)?$|^(what's |what is )?(the |my )?battery at$|^(check )?(the |my )?battery$/.test(t)) return { kind: "battery" };

  // Mods (#285): before the question gate, since "what mods do i have" and "why was my mod turned off" are answered here.
  const md = modsIntent(t);
  if (md) return md;

  // Only commands from here on: "is bluetooth on", "what alarms do i have", "how long is left on the timer" are
  // questions for the brain (a question once turned Bluetooth on: "is bluetooth on" read as "bluetooth on").
  if (QUESTION.test(t)) return null;

  // Timers and alarms, like levels and toggles, only as whole commands: "search the web for the best alarm clock app for
  // 7 am" must not set an alarm, nor "find a video on how to cancel timers" cancel the owner's timers (11-07).
  const core = levelCore(t);
  if (/\btimers?\b/.test(t) && TIMER_CMD.test(core)) {
    if (/\b(cancel|stop|delete|remove|clear|end)\b/.test(t)) return { kind: "timer-cancel" };
    const s = readDuration(t);
    if (s) return { kind: "timer", seconds: Math.min(86400, s) };
    return { kind: "incomplete", say: "For how long? Say, for example, set a timer for five minutes." };
  }
  const dur = /^(remind me in|count ?down) (.+)/.exec(t);
  if (dur) { const s = readDuration(dur[2]); if (s) return { kind: "timer", seconds: Math.min(86400, s) }; }

  if (/\b(alarm|wake me( up)?)\b/.test(t) && ALARM_CMD.test(core) && !/\b(cancel|delete|remove|stop|turn off)\b/.test(t)) {
    const m = /\b(?:for|at|to)\b (.+)$/.exec(t) || /wake me(?: up)? (.+)$/.exec(t);
    const time = m ? readClock(m[1], now) : null;
    if (time) return { kind: "alarm", time, label: "Alarm" };
    return { kind: "incomplete", say: "For what time? Say, for example, set an alarm for 7 AM." };
  }

  const tog = [["flashlight", /\b(flash ?light|torch)\b/], ["wifi", /\bwifi\b/], ["bluetooth", /\bbluetooth\b/], ["dnd", /\b(do not disturb|don't disturb|dnd|quiet mode|focus mode)\b/]];
  // Whole commands only, as for levels: "search the web for why my bluetooth turns off" must not turn Bluetooth off.
  const togWhole = TOGGLE_CMD.test(levelCore(t));
  for (const [what, re] of tog) {
    if (!togWhole) break;
    if (!re.test(t)) continue;
    const on = onOff(t);
    if (on !== null) return { kind: "toggle", what, on };
  }

  // Level commands only as a whole command ("turn the brightness down", "volume to 40", "make it brighter"), never a
  // phrase inside a longer request: on 11-07 "read me ... scrolling down one screen at a time" set the brightness to 1%
  // ("screen" + "down", and "at a" read as the number 1). LEVEL_CMD has the grammar.
  const whole = LEVEL_CMD.test(levelCore(t));
  for (const what of ["brightness", "volume"]) {
    if (!whole) break;
    const word = what === "brightness" ? /\b(brightness|brighter|dimmer|dim)\b/ : /\b(volume|louder|quieter|softer)\b/;
    // "screen" is about light only next to a light word or an explicit number ("make the screen darker", "screen to 40").
    const screenLight = what === "brightness" && /\bscreen\b/.test(t) && (/\b(darker|lighter|brighter|dimmer|dim|bright)\b/.test(t) || /\d/.test(t));
    if (!word.test(t) && !screenLight) continue;
    const pct = /(\d{1,3}) ?(%|percent)?/.exec(t);
    if (pct && (/\b(to|at|set)\b/.test(t) || new RegExp(`^${LV_SUBJ} [0-9]{1,3}(?: ?%| percent)?$`).test(levelCore(t)))) return { kind: "level", what, value: Math.max(what === "brightness" ? 1 : 0, Math.min(100, +pct[1])) };
    const words = t.split(" ");
    const k = words.findIndex((w, i) => !/^(a|an)$/.test(w) && readNumber(words, i) && /^(to|at)$/.test(words[i - 1] || ""));
    if (k >= 0) return { kind: "level", what, value: Math.max(what === "brightness" ? 1 : 0, Math.min(100, readNumber(words, k).value)) };   // a spoken "zero" never blacks out the panel
    if (/\b(max(imum)?|full)\b/.test(t)) return { kind: "level", what, value: 100 };
    if (/\b(min(imum)?|lowest)\b/.test(t)) return { kind: "level", what, value: what === "brightness" ? 1 : 5 };
    if (/\b(up|increase|raise|higher|brighter|lighter|louder|turn up)\b/.test(t)) return { kind: "level", what, step: 15 };
    if (/\b(down|decrease|lower|dimmer|dim|darker|quieter|softer|turn down)\b/.test(t)) return { kind: "level", what, step: -15 };
  }
  if (/^(mute|silence)( (the )?(phone|sound|volume|audio))?$/.test(t)) return { kind: "mute", on: true };
  if (/^unmute( (the )?(phone|sound|volume|audio))?$/.test(t)) return { kind: "mute", on: false };

  // "call 555 1212", "dial five five five ...", "call mom": the Phone app's framework places it (shell/calls.mjs).
  const cl = /^(call|dial|phone|ring up) (.+?)( (on|with|using|through) (google )?voice)?$/.exec(t);
  if (cl && !/\b(me|back|it|this|that)\b/.test(cl[2]) && cl[2].split(" ").length <= 15) {
    const number = spokenNumber(cl[2]);
    if (number) return { kind: "call", number };
    if (cl[2].split(" ").length <= 3) return { kind: "call", name: cl[2] };
  }

  const op = /^(open|launch|start|run|show( me)?) (the )?(.+?)( app)?$/.exec(t);
  if (op && op[4].split(" ").length <= 4) return { kind: "open", name: op[4] };
  return null;
}

// ---- mods by voice (#285, docs/MODS-V2.md "Voice") ----
// "turn off my mods" (the stock look), "turn my mods back on", "turn on the orange clock mod", "what mods do i have",
// "why was my mod turned off". Whole commands only, like the switches above: "search the web for minecraft mods" is
// the brain's. A named mod needs the word "mod" after its name. Speech to text often writes "mode" for "mod"; that
// form is only a mod command when a mod has that name (loose: true, doIntent hands it back otherwise), so "turn on
// dark mode" still reaches the brain.
const MOD_W = "(?:mods?|modifications?)";
const MOD_ALL = `(?:(?:all|every one|each) (?:of )?)?(?:(?:my|the|your) )?(?:own )?${MOD_W}`;
const MOD_STOCK = [
  new RegExp(`^(?:turn|switch|shut|put) off ${MOD_ALL}$`), new RegExp(`^(?:turn|switch|shut) ${MOD_ALL} off$`),
  new RegExp(`^(?:disable|deactivate|stop|pause) ${MOD_ALL}$`), new RegExp(`^(?:no|without) ${MOD_W}$`), /^mods? off$/,
  /^(?:(?:turn|switch|put) on|use|go (?:back )?to|switch (?:back )?to|change to|set) (?:the )?stock(?: look| theme| style| look and feel)?$/,
  /^(?:the )?stock(?: look| theme)? on$/, /^(?:get rid of|remove|hide) (?:all )?(?:my|the) mods for now$/,
];
const MOD_UNSTOCK = [
  new RegExp(`^(?:turn|switch|put) (?:back )?on ${MOD_ALL}(?: back| again)?$`), new RegExp(`^(?:turn|switch) ${MOD_ALL} (?:back )?on(?: again)?$`),
  new RegExp(`^(?:enable|reenable|re-enable|activate|restore|bring back) ${MOD_ALL}(?: back| again)?$`), new RegExp(`^bring ${MOD_ALL} back$`),
  /^mods? (?:back )?on$/, /^(?:turn|switch) off (?:the )?stock(?: look| theme)?$/, /^(?:the )?stock(?: look| theme)? off$/,
  /^(?:stop using|leave) (?:the )?stock(?: look| theme)?$/,
];
const MOD_LIST = [
  new RegExp(`^(?:what|which) ${MOD_W} (?:do i have|have i got|are (?:there|on|installed|turned on|running)|do i have (?:on|installed|turned on))$`),
  new RegExp(`^(?:list|name|tell me|read (?:me )?|what are) (?:all )?(?:of )?(?:my|the) ${MOD_W}$`), /^what (?:are )?(?:my|the) mods$/,
  new RegExp(`^(?:do i have|have i got) any ${MOD_W}(?: on| installed)?$`), /^how many mods do i have(?: on)?$/,
];
// "why was my mod turned off", "why did the orange clock mod turn off", "why are my mods off"
const MOD_WHY = /^why (?:(?:was|is|did|were|are|has|have|'s) )?(?:my|the) (?:(.+?) )?(mods?|mode)(?: (?:been|get|got|gets))? ?(?:turned|switched|shut|turn|switch|shut|go|went|gone|stopped|stop|suspended|disabled)?(?: off| down)?$/;
const MOD_NAMED = [
  /^(?:turn|switch|put) (on|off) (?:the |my )?(.+?) (mod|mode)$/, /^(?:turn|switch) (?:the |my )?(.+?) (mod|mode) (on|off)$/,
  /^(enable|disable|activate|deactivate|start|stop) (?:the |my )?(.+?) (mod|mode)$/, /^(?:the |my )?(.+?) (mod|mode) (on|off)$/,
];
const MOD_GENERIC = /^(?:all|every|each|my|the|your|of|own)( (?:all|every|each|my|the|your|of|own))*$/;
export function modsIntent(t) {
  if (!/\b(mods?|modifications?|mode|stock)\b/.test(t)) return null;
  if (MOD_STOCK.some((r) => r.test(t))) return { kind: "mods", act: "stock" };
  if (MOD_UNSTOCK.some((r) => r.test(t))) return { kind: "mods", act: "unstock" };
  if (MOD_LIST.some((r) => r.test(t))) return { kind: "mods", act: "list" };
  const w = MOD_WHY.exec(t);
  if (w) {
    const name = w[1] && !MOD_GENERIC.test(w[1]) ? w[1] : null;
    if (w[2] === "mode" && !name) return null;
    return { kind: "mods", act: "why", ...(name ? { name } : {}), ...(w[2] === "mode" ? { loose: true } : {}) };
  }
  if (QUESTION.test(t)) return null;   // "is my clock mod on" is a question for the brain
  if (TOGGLE_CMD.test(levelCore(t)) || LEVEL_CMD.test(levelCore(t))) return null;   // "turn do not disturb mode on" is the switch
  for (const [i, re] of MOD_NAMED.entries()) {
    const m = re.exec(t);
    if (!m) continue;
    const [verb, name, word] = i === 1 || i === 3 ? [m[3], m[1], m[2]] : [m[1], m[2], m[3]];
    if (!name || MOD_GENERIC.test(name) || name.split(" ").length > 6) continue;
    const on = /^(on|enable|activate|start)$/.test(verb);
    return { kind: "mods", act: on ? "on" : "off", name, ...(word === "mode" ? { loose: true } : {}) };
  }
  return null;
}

// Which mod a spoken name means: {mod}, {many: [mods]} (ask which), or {none: true}. Mod names are typed ("Orange
// clock", "Compact shade v2"); speech gives lowercase words, sometimes a word off ("orange clocks"). An exact name
// wins; then every spoken word in the name (or the name's words all spoken), each word allowed one letter off when
// it is longer than three letters.
const MOD_STOP = new Set(["the", "my", "a", "an", "mod", "mods", "mode", "one", "look", "theme"]);
const modWords = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((x) => x && !MOD_STOP.has(x));
function near1(a, b) {
  if (a === b) return true;
  if (a.length <= 3 || b.length <= 3 || Math.abs(a.length - b.length) > 1) return a.replace(/s$/, "") === b.replace(/s$/, "");
  let i = 0, j = 0, d = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++d > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return d + (a.length - i) + (b.length - j) <= 1;
}
export function modPick(mods, said) {
  const sw = modWords(said);
  if (!sw.length) return { none: true };
  const key = sw.join(" ");
  const exact = mods.filter((m) => modWords(m.name).join(" ") === key);
  if (exact.length === 1) return { mod: exact[0] };
  if (exact.length > 1) return { many: exact };
  const has = (ws, w) => ws.some((x) => near1(x, w));
  const hit = mods.filter((m) => { const nw = modWords(m.name); return nw.length && (sw.every((w) => has(nw, w)) || nw.every((w) => has(sw, w))); });
  if (hit.length === 1) return { mod: hit[0] };
  if (hit.length > 1) {
    // "orange clock" with "Orange clock" and "Orange clock big": the one with no extra words
    const tight = hit.filter((m) => modWords(m.name).length === sw.length);
    return tight.length === 1 ? { mod: tight[0] } : { many: hit };
  }
  return { none: true };
}

const orList = (xs) => (xs.length <= 2 ? xs.join(" or ") : `${xs.slice(0, -1).join(", ")}, or ${xs[xs.length - 1]}`);
const andList = (xs) => (xs.length <= 2 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")}, and ${xs[xs.length - 1]}`);
const endDot = (s) => { const x = String(s || "").trim(); return !x ? "" : /[.!?]$/.test(x) ? x : x + "."; };

// Run a mods intent against the phone's API: api(path, body?) -> JSON or null (assistant.mjs api). Voice never gives
// the owner's OK: a mod that waits for it is not switched on, and the OK sheet opens on the screen (mods.mjs
// setEnabled). On the lock screen only turning mods off works (assistant.mjs lockedOk lets only stock and off
// through, and this answers "unlock first" for anything else that gets here). Returns {say, show?} or null (a loose
// "mode" command that matched no mod: the brain decides).
export async function modsDo(it, api, { locked = false } = {}) {
  const unlock = { say: "Unlock the phone first, then ask again." };
  if (locked && it.act !== "stock" && it.act !== "off") return unlock;
  if (it.act === "stock") {
    const r = await api("/api/mods/stock", { on: true });
    return r && r.ok !== false ? { say: "Your mods are off. The phone has its stock look." } : { say: "I couldn't turn your mods off." };
  }
  if (it.act === "unstock") {
    const r = await api("/api/mods/stock", { on: false });
    if (!r || r.ok === false) return { say: "I couldn't turn your mods back on." };
    if (r.forced) return { say: "Your mods stay off for now: the phone was started with mods turned off. They come back after a restart without that." };
    const on = (r.mods || []).filter((m) => m.enabled);
    const off = (r.mods || []).filter((m) => !m.enabled && m.suspended);
    const head = !(r.mods || []).length ? "The stock look is off, but you don't have any mods yet." : on.length ? `Your mods are back on${on.length > 1 ? `: ${on.length} of them` : ""}.` : "The stock look is off, but none of your mods are switched on.";
    return { say: head + (off.length ? ` ${andList(off.slice(0, 3).map((m) => m.name))} ${off.length === 1 ? "is" : "are"} still off. Ask why, or open Mods.` : "") };
  }
  const l = await api("/api/mods");
  if (!l || !Array.isArray(l.mods)) return locked ? unlock : { say: "I can't read your mods right now." };
  if (it.act === "list") {
    if (!l.mods.length) return { say: "You don't have any mods yet. Ask me to make one." };
    const on = l.mods.filter((m) => m.enabled), off = l.mods.filter((m) => !m.enabled);
    const names = (xs) => andList(xs.slice(0, 5).map((m) => m.name)) + (xs.length > 5 ? `, and ${xs.length - 5} more` : "");
    const parts = [`You have ${l.mods.length === 1 ? "one mod" : `${l.mods.length} mods`}.`];
    if (on.length) parts.push(`On: ${names(on)}.`);
    if (off.length) parts.push(`Off: ${names(off)}.`);
    if (l.stock) parts.push("The stock look is on, so none of them show right now.");
    return { say: parts.join(" ") };
  }
  if (it.act === "why") {
    let pick = null;
    if (it.name) {
      const p = modPick(l.mods, it.name);
      if (p.none) return it.loose ? null : { say: `I couldn't find a mod called ${it.name}.` };
      if (p.many) return { say: `Which one: ${orList(p.many.slice(0, 4).map((m) => m.name))}?` };
      pick = p.mod;
      if (pick.enabled) return { say: l.stock ? `${pick.name} is switched on, but the stock look is on, so no mods show.` : `${pick.name} is on.` };
      if (pick.suspended?.reason) return { say: `${pick.name} was turned off because ${lowerFirst(endDot(pick.suspended.reason))}` };
      if (pick.needsOk) return { say: `${pick.name} is waiting for your OK on the screen.` };
      return { say: `${pick.name} is off. Nothing turned it off by itself, so it was switched off by hand.` };
    }
    const s = l.suspended;
    if (s && s.reason) {
      const who = s.stock ? "Your mods were" : s.names?.length === 1 ? `${s.names[0]} was` : s.names?.length ? `${andList(s.names.slice(0, 3))} were` : "Your mods were";
      return { say: `${who} turned off because ${lowerFirst(endDot(s.reason))}` };
    }
    const sus = l.mods.filter((m) => !m.enabled && m.suspended?.reason).sort((a, z) => String(z.suspended.at || "").localeCompare(String(a.suspended.at || "")));
    if (sus.length) return { say: `${sus[0].name} was turned off because ${lowerFirst(endDot(sus[0].suspended.reason))}${sus.length > 1 ? ` ${sus.length - 1} more ${sus.length === 2 ? "was" : "were"} turned off too; they're in Mods.` : ""}` };
    if (l.stock) return { say: "The stock look is on, so all your mods are off. Say \"turn my mods back on\" to bring them back." };
    return { say: "None of your mods were turned off by the phone." };
  }
  // on or off by name
  const p = modPick(l.mods, it.name);
  if (p.none) return it.loose && !locked ? null : { say: `I couldn't find a mod called ${it.name}.` };
  if (p.many) return { say: `Which one: ${orList(p.many.slice(0, 4).map((m) => m.name))}?` };
  const m = p.mod;
  if (it.act === "off") {
    if (!m.enabled) return { say: `${m.name} is already off.` };
    const r = await api(`/api/mods/${encodeURIComponent(m.id)}/enable`, { enabled: false });
    return r && r.ok !== false ? { say: `${m.name} is off.` } : { say: `I couldn't turn ${m.name} off.` };
  }
  if (m.enabled && !m.needsOk) return { say: l.stock ? `${m.name} is on, but the stock look is on, so no mods show. Say "turn my mods back on" to see it.` : `${m.name} is already on.` };
  const r = await api(`/api/mods/${encodeURIComponent(m.id)}/enable`, { enabled: true });
  // needs-ok: the sheet opens on the screen; the owner's voice is never the OK
  if (r?.code === "needs-ok" || r?.needsOk) return { say: `${m.name} runs code, so it needs your OK on the screen first.` };
  if (!r || r.ok === false) return { say: r?.error ? `I couldn't turn ${m.name} on: ${endDot(r.error)}` : `I couldn't turn ${m.name} on.` };
  return { say: r.stock ? `${m.name} is on, but the stock look is on, so no mods show. Say "turn my mods back on" to see it.` : `${m.name} is on.` };
}
const lowerFirst = (s) => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);

// ---- weather questions: which place and which day ----
// Speech to text gives lowercase words without punctuation: "what's the weather in san francisco california right
// now", "will it rain in london this weekend", "how hot is it in phoenix tomorrow". weatherQuery(t) takes a
// normalized text and returns {place, day, about}: place is the words after in/for/at (null means here), day is
// null (now), "today", "tonight", "tomorrow", "after" (the day after tomorrow), "weekend" or a weekday name, and
// about is "rain", "snow" or null. The place is looked up later (shell/weather.mjs voiceWeather).
const WEATHER_RE = /\b(weather|forecast|temperature|how (hot|cold|warm|chilly) (is it|will it be|is it going to be)|(is it|will it|is it going to|it's going to) (be )?(rain|raining|snow|snowing|sunny|cloudy|windy|hot|cold)|do i need an umbrella)\b/;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const DAY_WORDS = [
  [/ (?:for |on )?(?:the )?day after tomorrow /, "after"],
  [/ (?:for |on )?tomorrow(?:'s)?(?: (?:morning|afternoon|evening|night))? /, "tomorrow"],
  [/ (?:for |on )?(?:tonight(?:'s)?|this evening|(?:later )?this night) /, "tonight"],
  [/ (?:for |on |over )?(?:this |the |next )?weekend /, "weekend"],
  [new RegExp(` (?:for |on )?(?:this |next |coming )?(${WEEKDAYS.join("|")})(?: (?:morning|afternoon|evening|night))? `), (m) => m[1]],
  [/ (?:for |in )?(?:today(?:'s)?|this morning|this afternoon|the morning|the afternoon|the rest of the day|later today) /, "today"],
];
const FILLER = / (?:right now|now|currently|at the moment|at this moment|please|like|outside|out|going to be|gonna be|will be|be|look like|looks like|looking like|then|forecast|weather|degrees|in fahrenheit|in celsius)$/;
const HERE_WORDS = /^(here|there|outside|out there|around here|near me|nearby|home|at home|my (area|location|town|city|place)|where i am|this area|the area|town|it|me|you)$/;

export function weatherQuery(t) {
  let s = ` ${t} `;
  let day = null;
  for (const [re, v] of DAY_WORDS) {
    const m = re.exec(s);
    if (!m) continue;
    if (!day) day = typeof v === "function" ? v(m) : v;
    s = s.slice(0, m.index) + " " + s.slice(m.index + m[0].length);
  }
  s = s.replace(/\s+/g, " ").trim();
  let place = null;
  // the place follows the weather words: "weather in X", "forecast for X", "is it raining in X", "how hot is it at X"
  const k = s.search(WEATHER_RE);
  const m = / (?:in|for|at|near|around) (.+)$/.exec(s.slice(Math.max(0, k)));
  if (m) {
    let p = m[1].trim();
    for (let i = 0; i < 4; i++) p = (" " + p).replace(FILLER, "").trim();
    p = p.replace(/^(the )?(city|town|village) of /, "").replace(/^(in|at|for) /, "").replace(/'s$/, "").trim();
    if (p && !HERE_WORDS.test(p) && p.split(" ").length <= 6 && /[a-z]/.test(p)) place = p;
  }
  const about = /\b(rain|raining|rainy|umbrella|showers?|drizzle)\b/.test(t) ? "rain" : /\b(snow|snowing|snowy)\b/.test(t) ? "snow" : null;
  return { place, day, about };
}

// What to say for a weather question. w: shell/weather.mjs voiceWeather() result (metric forecast with
// daily and hourly arrays in the place's local time, offset = its UTC offset in seconds, name, label);
// q: weatherQuery() result; units "us" or "metric"; nowMs for tests.
const WET = (c) => (c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95;
const SNOWY = (c) => (c >= 71 && c <= 77) || c === 85 || c === 86;
export function weatherSay(w, q = {}, units = "us", nowMs = Date.now()) {
  const f = (c) => Math.round(units === "metric" ? c : c * 9 / 5 + 32);
  const d = w.daily || {}, times = d.time || [];
  const where = w.label || w.name || "";
  const IN = where ? ` in ${where}` : "";
  const local = new Date(nowMs + (Number(w.offset) || 0) * 1000);   // UTC fields read as the place's local time
  const today = local.toISOString().slice(0, 10);
  let i0 = times.indexOf(today); if (i0 < 0) i0 = 0;
  const wd = local.getUTCDay();
  const rainBit = (p, code, force) => {
    if (q.about === "snow") return SNOWY(code) ? " Snow is likely." : " No snow is expected.";
    if (p == null) return "";
    if (p >= 20 || force) return p < 10 ? " No rain is expected." : ` There's a ${Math.round(p / 10) * 10} percent chance of rain.`;
    return "";
  };
  const one = (i) => {
    if (i >= times.length || d.temperature_2m_max?.[i] == null) return null;
    const code = d.weather_code?.[i];
    return { words: weatherWords(code) || "fair", code, hi: f(d.temperature_2m_max[i]), lo: f(d.temperature_2m_min[i]), rain: d.precipitation_probability_max?.[i] ?? null };
  };
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const dayName = (i) => cap(WEEKDAYS[(wd + i) % 7]);
  const days = times.length - i0;
  const tooFar = () => `I only have the forecast for the next ${days} days.`;

  if (q.day === "weekend") {
    const sat = (6 - wd + 7) % 7, list = wd === 0 ? [0] : [sat, sat + 1];
    const parts = list.map((o) => { const x = one(i0 + o); return x ? `${dayName(o)} ${x.words}, high ${x.hi}, low ${x.lo}${x.rain >= 20 ? `, ${Math.round(x.rain / 10) * 10} percent chance of rain` : ""}.` : null; }).filter(Boolean);
    if (!parts.length) return tooFar();
    return `This weekend${IN}: ${parts.join(" ")}`;
  }
  if (q.day === "tonight") {
    const h = w.hourly || {}, ht = h.time || [];
    let lo = null, rain = 0, code = null;
    const next = new Date(local.getTime() + 86400000).toISOString().slice(0, 10);
    for (let i = 0; i < ht.length; i++) {
      const [dd, hh] = [ht[i].slice(0, 10), Number(ht[i].slice(11, 13))];
      if (!((dd === today && hh >= 18) || (dd === next && hh < 6))) continue;
      const tc = h.temperature_2m?.[i];
      if (tc != null && (lo == null || tc < lo)) lo = tc;
      rain = Math.max(rain, h.precipitation_probability?.[i] ?? 0);
      const c = h.weather_code?.[i];
      if (c != null && (code == null || c > code)) code = c;
    }
    if (lo == null) { const x = one(i0 + 1); if (!x) return tooFar(); return `Tonight${IN}: low around ${x.lo}.${rainBit(x.rain, x.code, q.about === "rain")}`; }
    return `Tonight${IN}: ${weatherWords(code) || "fair"}, low around ${f(lo)}.${rainBit(rain, code, q.about === "rain")}`;
  }
  let off = null;
  if (q.day === "tomorrow") off = 1;
  else if (q.day === "after") off = 2;
  else if (WEEKDAYS.includes(q.day)) off = (WEEKDAYS.indexOf(q.day) - wd + 7) % 7;
  if (off) {
    const x = one(i0 + off);
    if (!x) return tooFar();
    const label = off === 1 ? "Tomorrow" : dayName(off);
    return `${label}${IN}: ${x.words}, high ${x.hi}, low ${x.lo}.${rainBit(x.rain, x.code, q.about === "rain")}`;
  }
  // now, today, or a weekday that is today
  const c = w.current, x = one(i0);
  if (!c) {
    if (!x) return "I can't get the weather right now.";
    return `Today${IN}: ${x.words}, high ${x.hi}, low ${x.lo}.${rainBit(x.rain, x.code, q.about === "rain")}`;
  }
  let lead = "";
  if (q.about === "rain") lead = WET(c.weather_code) ? `Yes, it's raining${IN}. ` : `It's not raining${IN} right now. `;
  if (q.about === "snow") lead = SNOWY(c.weather_code) ? `Yes, it's snowing${IN}. ` : `It's not snowing${IN} right now. `;
  const now = lead ? `It's ${f(c.temperature_2m)} degrees and ${weatherWords(c.weather_code) || "fair"}.` : `It's ${f(c.temperature_2m)} degrees and ${weatherWords(c.weather_code) || "fair"}${IN}.`;
  const rest = x ? ` Today's high is ${x.hi}, low ${x.lo}.${q.about === "snow" ? "" : rainBit(x.rain, x.code, q.about === "rain").replace("chance of rain.", "chance of rain today.")}` : "";
  return lead + now + rest;
}

// ---- the voice brain's helpers (shell/assistant.mjs) ----
// Everything that parse() does not answer goes to one planner, the voice agent (shell/agents.mjs voiceAsk),
// which has the phone's tools and decides itself whether to read, act or start a task. There is no keyword
// routing here any more: these helpers only format what the brain is told and what the overlay shows.

// The line in front of every question to the brain: the time and a compact view of the phone's state from
// shell/device.mjs snapshot(), so a question like "how hot is the CPU" needs no tool round trip (about 1.3 s
// of model time). snap may be null or partial; missing values are left out.
// where: location.here({cached: true}) (null: nothing known; undefined: leave the place out). Only the coarse place
// goes in, with where it came from; coordinates are for the get_location tool.
const SOURCES = { gps: "GPS fix", wifi: "Wi-Fi position", last: "last known GPS fix", ip: "guessed from the internet connection" };
export function placeLine(h) {
  if (h === undefined) return "";
  if (!h) return "Location: not known yet.";
  if (h.locationOff && !h.name) return "Location is switched off.";
  const town = h.name && h.name !== "My Location" ? [h.name, h.region].filter(Boolean).join(", ") : "";
  const age = h.ageS < 90 ? "just now" : h.ageS < 5400 ? `${Math.round(h.ageS / 60)} min ago` : `${Math.round(h.ageS / 3600)} h ago`;
  const how = `${SOURCES[h.source] || h.source}${h.source === "ip" ? "" : `, within ${Math.round(h.accuracy_m)} m`}, ${age}`;
  if (h.locationOff) return `Location is switched off${town ? `; the internet connection suggests ${town}, which is only a rough guess` : ""}.`;
  return `Location: ${h.approx ? "roughly " : "near "}${town || "an unnamed place"} (${how}).`;
}
export function contextLine(snap, now = new Date(), where = undefined) {
  const when = now.toLocaleString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }) +
    (Intl.DateTimeFormat().resolvedOptions().timeZone ? `, time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}` : "");
  const parts = [];
  const s = snap || {};
  const onOff = (v) => (v ? "on" : "off");
  if (s.os?.kernel) parts.push(`kernel ${s.os.kernel}`);
  const cpuC = s.cpu?.tempC ?? s.cpu?.tempMaxC;   // tempC: the median of the CPU sensors (device.mjs)
  if (cpuC != null) parts.push(`CPU ${Math.round(cpuC)} C${s.cpu.skinC != null ? ` (case ${Math.round(s.cpu.skinC)} C)` : ""}`);
  if (s.battery?.percent != null) {
    // The time estimate too: without it, "How long will my battery last?" cost a phone_device_status round trip
    // in every new conversation (first audio 4 to 9 s instead of 2.5, 2026-10-22).
    const b = s.battery, dur = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`);
    const left = b.charging && b.minutesToFull > 0 ? `, full in about ${dur(Math.round(b.minutesToFull))}`
      : !b.charging && b.minutesToEmpty > 0 ? `, about ${dur(Math.round(b.minutesToEmpty))} left` : "";
    parts.push(`battery ${b.percent}%${b.status ? ` ${String(b.status).toLowerCase()}` : ""}${left}`);
  }
  const w = s.network?.wifi;
  if (w) parts.push(w.on === false ? "Wi-Fi off" : w.ssid ? `Wi-Fi ${w.ssid}` : "Wi-Fi not connected");
  if (s.network?.bluetooth && typeof s.network.bluetooth.on === "boolean") parts.push(`Bluetooth ${onOff(s.network.bluetooth.on)}`);
  if (s.audio?.volume != null) parts.push(`volume ${s.audio.volume}%${s.audio.muted ? " muted" : ""}`);
  if (s.audio?.media?.title) parts.push(`${s.audio.media.playing ? "playing" : "paused"}: ${s.audio.media.title}${s.audio.media.artist ? ` by ${s.audio.media.artist}` : ""}`);
  if (s.display?.brightness != null) parts.push(`brightness ${s.display.brightness}%`);
  const m = s.modes || {};
  for (const [k, name] of [["dnd", "Do Not Disturb"], ["batterySaver", "battery saver"], ["flashlight", "flashlight"], ["nightLight", "night light"]]) {
    if (typeof m[k] === "boolean") parts.push(`${name} ${onOff(m[k])}`);
  }
  if (s.apps) {
    parts.push(s.apps.onHomeScreen ? "on the home screen" : s.apps.foreground ? `${s.apps.foreground} in front` : "");
    // The open apps too: "which apps are open" cost a phone_running_apps round trip (4.7 s to first audio, 2026-10-22).
    if (Array.isArray(s.apps.windows) || Array.isArray(s.apps.background)) {
      const names = [...new Set([...(s.apps.windows || []), ...(s.apps.background || [])].map((a) => a && a.name).filter(Boolean))];
      const MAX = 6;
      parts.push(!names.length ? "no apps open, none in the background"
        : `open apps (background ones included): ${names.slice(0, MAX).join(", ")}${names.length > MAX ? ` and ${names.length - MAX} more` : ""}`);
    }
  }
  const place = placeLine(where);
  return `(It is ${when}.${place ? ` ${place}` : ""}${parts.filter(Boolean).length ? ` Phone: ${parts.filter(Boolean).join(", ")}.` : ""})`;
}

// "bash" + "uname -r" -> "Running uname -r": what an agent is doing, for the overlay's status line and a task's steps.
export function toolStatus(name, detail) {
  const n = String(name || "").toLowerCase(), d = String(detail || "").split("\n")[0].replace(/^\/home\/[^/]+\/phone\//, "").replace(/^\/home\/[^/]+\//, "~/").slice(0, 60);
  if (/todo/.test(n)) return "Planning the steps";
  const verb = /bash|shell|exec|command/.test(n) ? "Running" : /write|create/.test(n) ? "Writing" : /edit|patch|change/.test(n) ? "Editing"
    : /read|view|cat/.test(n) ? "Reading" : /grep|glob|find|list|ls/.test(n) ? "Looking through" : /search/.test(n) ? "Searching" : /fetch/.test(n) ? "Fetching"
    : "Using " + (name || "a tool");
  return d ? `${verb} ${d}` : verb === "Running" ? "Running a command" : verb;
}

// The brain's own tool calls, for the overlay while it works: "phone_device_status" -> "Checking the phone".
export function brainToolStatus(name) {
  const n = String(name || "").replace(/^phone_/, "");
  return ({ device_status: "Checking the phone", list_apps: "Looking at your apps", running_apps: "Looking at open apps", notifications: "Reading notifications",
    alarms_and_timers: "Checking alarms and timers", weather: "Getting the weather", now: "Checking the time", set_toggle: "Changing a setting",
    set_level: "Adjusting", open_app: "Opening the app", timer_set: "Setting a timer", timer_cancel: "Cancelling the timer", alarm_set: "Setting an alarm",
    media: "Media controls", screenshot: "Taking a screenshot", app_check: "Checking the app", phone_task: "Starting the task", task_status: "Checking on the task",
    undo_last_change: "Undoing the last change", websearch: "Searching the web", webfetch: "Reading a web page",
    screen_read: "Looking at the screen", screen_look: "Looking at the screen", screen_act: "Using the screen", load_tools: "Loading tools", tap: "Tapping", type_text: "Typing", scroll: "Scrolling",
    swipe: "Swiping", navigate: "Going back" })[n] || "Working";
}

// What a task (a full agent turn in ~/phone) is asked. The request is the brain's own, self-contained wording.
export function taskPrompt(request) {
  return `[Voice assistant task] The owner asked by voice for this change on the phone: "${String(request).trim()}"\n` +
    "Do it now, as one change. The owner is waiting for the answer: once it works, stop and report, within a few minutes. " +
    "For an app: when bin/app-check apps/<id> --render prints ok and its screenshot looks right, finish; if something could not " +
    "be checked (the phone is locked), finish anyway and say so. When you are done, end with one short plain sentence saying what you did (it is read aloud): " +
    "no markdown, code or file paths in that sentence.";
}

// What the brain is told when a task ends, so it says the outcome in its own words.
export function taskResultMessage(task) {
  const reply = speakable(task.reply || "").slice(0, 1200);
  if (task.state === "done") return `[Task result] The phone task "${task.request}" finished. The agent said: "${reply || "(nothing)"}". Tell the owner the outcome in one short sentence.`;
  return `[Task result] The phone task "${task.request}" failed${task.error ? ` (${task.error})` : ""}.${reply ? ` The agent said: "${reply}".` : ""} Tell the owner in one short sentence.`;
}

// The same outcome kept as background in a voice session (voiceNote, noReply) after the owner already saw or heard it.
// It carries no instruction: a turn-to-answer wording made the next, unrelated question repeat the task's result (#49).
export function taskResultNote(task, shown = "It was shown to the owner") {
  const reply = speakable(task.reply || "").slice(0, 600);
  const said = reply ? `; the agent said: "${reply}"` : "";
  const what = task.state === "done" ? `finished${said}` : `failed${task.error ? ` (${task.error})` : ""}${said}`;
  return `[Background, already told] The phone task "${task.request}" ${what}. ${shown}. Do not repeat or answer this; use it only if the owner asks about that task.`;
}

// Words for WMO weather codes (Open-Meteo).
// The overlay's weather card (ui/assistant.js paintCard): now, today's high and low, and the next days.
export function weatherCard(w, units = "us", nowMs = Date.now()) {
  const f = (c) => (c == null ? null : Math.round(units === "metric" ? c : c * 9 / 5 + 32));
  const d = w.daily || {}, times = d.time || [], c = w.current || {};
  const local = new Date(nowMs + (Number(w.offset) || 0) * 1000);
  let i0 = times.indexOf(local.toISOString().slice(0, 10)); if (i0 < 0) i0 = 0;
  const days = [];
  for (let i = i0; i < Math.min(times.length, i0 + 5); i++) {
    const wd = new Date(times[i] + "T12:00:00Z").getUTCDay();
    days.push({ name: i === i0 ? "Today" : WEEKDAYS[wd].slice(0, 3).replace(/^./, (x) => x.toUpperCase()),
      code: d.weather_code?.[i] ?? null, hi: f(d.temperature_2m_max?.[i]), lo: f(d.temperature_2m_min?.[i]) });
  }
  return { type: "weather", place: w.label || w.name || "", temp: f(c.temperature_2m), code: c.weather_code ?? d.weather_code?.[i0] ?? null,
    night: c.is_day === 0, words: weatherWords(c.weather_code) || "", hi: days[0]?.hi ?? null, lo: days[0]?.lo ?? null, days };
}

export function weatherWords(code) {
  const c = Number(code);
  if (c === 0) return "clear";
  if (c === 1) return "mostly clear";
  if (c === 2) return "partly cloudy";
  if (c === 3) return "cloudy";
  if (c === 45 || c === 48) return "foggy";
  if (c >= 51 && c <= 57) return "drizzly";
  if (c >= 61 && c <= 67) return "rainy";
  if (c >= 71 && c <= 77) return "snowy";
  if (c >= 80 && c <= 82) return "showery";
  if (c >= 85 && c <= 86) return "snow showers";
  if (c >= 95) return "stormy";
  return "";
}

export function sayDuration(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const part = (n, w) => (n ? `${n} ${w}${n === 1 ? "" : "s"}` : "");
  return [part(h, "hour"), part(m, "minute"), part(sec, "second")].filter(Boolean).join(" and ").replace(/ and (?=.* and )/, ", ");
}

export function sayClock(hhmm) {
  let [h, m] = hhmm.split(":").map(Number);
  const pm = h >= 12;
  h = h % 12 || 12;
  return `${h}${m ? ":" + String(m).padStart(2, "0") : ""} ${pm ? "PM" : "AM"}`;
}

// Text an agent wrote, made fit to read aloud: no code, links, markdown marks or list bullets.
export function speakable(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/```[\s\S]*$/, " ")   // a code block still being written
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s*[#>*+-]+\s*/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~|]/g, "")
    .replace(/\s+/g, " ").trim();
}

// Sentences of a text: a sentence ends at . ! or ? (and closing quotes) followed by a space, so "7.3.0" or
// "3.5" stay whole. final false (text still streaming in): the last piece is left out, it may go on.
export function sentences(text, final = true) {
  const t = String(text || "").trim();
  if (!t) return [];
  const parts = t.split(/(?<=[.!?]["')]*)\s+/).map((x) => x.trim()).filter(Boolean);
  if (!final) parts.pop();
  return parts;
}

// The brain is about to call a tool: of the text it wrote so far, the n sentences already spoken stay and
// the rest (the model thinking aloud before the call) is dropped. -> {keep, dropped}
export function dropUnsaid(reply, n) {
  const said = sentences(speakable(reply || ""), false).slice(0, n).join(" ");
  const all = speakable(reply || "");
  return { keep: said ? said + " " : "", dropped: all.slice(said.length).trim() };
}

export function spoken(text, max = 300) {
  const t = speakable(text);
  let out = "";
  for (const s of sentences(t).slice(0, 3)) {
    if (out && (out + " " + s).length > max) break;
    out += (out ? " " : "") + s;
  }
  out = out.trim() || t.slice(0, max);
  return { text: out, cut: out.length + 5 < t.length };
}

// ---- numbers to words before speech: the natural voices read digits unevenly ("72", "6:45",
// "70%"), so everything numeric is spelled out the way a person says it.
const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS_W = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
function under1000(n) {
  const h = Math.floor(n / 100), r = n % 100;
  const rest = r < 20 ? ONES[r] : TENS_W[Math.floor(r / 10)] + (r % 10 ? "-" + ONES[r % 10] : "");
  return h ? ONES[h] + " hundred" + (r ? " " + rest : "") : rest;
}
export function numberWords(n) {
  if (!Number.isFinite(n)) return String(n);
  if (n < 0) return "minus " + numberWords(-n);
  if (!Number.isInteger(n)) {
    const [i, f] = String(n).split(".");
    return numberWords(Number(i)) + " point " + f.split("").map((d) => ONES[d]).join(" ");
  }
  if (n === 0) return "zero";
  const parts = [];
  for (const [v, w] of [[1e9, "billion"], [1e6, "million"], [1e3, "thousand"]]) {
    if (n >= v) { parts.push(under1000(Math.floor(n / v)) + " " + w); n %= v; }
  }
  if (n) parts.push(under1000(n));
  return parts.join(" ");
}
function yearWords(y) {   // 1999 -> nineteen ninety-nine, 2026 -> twenty twenty-six, 2005 -> two thousand five
  if (y >= 2000 && y < 2010) return numberWords(y);
  const a = Math.floor(y / 100), b = y % 100;
  return under1000(a) + " " + (b === 0 ? "hundred" : b < 10 ? "oh " + ONES[b] : under1000(b));
}
export function speechText(text) {
  return String(text || "")
    .replace(/(\d{1,2}):(\d{2})\s*([ap])\.?m\.?\b/gi, (_, h, m, ap) => `${numberWords(+h)}${m === "00" ? "" : " " + (m[0] === "0" ? "oh " + ONES[+m[1]] : numberWords(+m))} ${ap.toUpperCase()}M`)
    .replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => `${numberWords(+h)} ${m === "00" ? "o'clock" : m[0] === "0" ? "oh " + ONES[+m[1]] : numberWords(+m)}`)
    .replace(/\$(\d[\d,]*)(?:\.(\d\d))?/g, (_, d, c) => { const n = Number(d.replace(/,/g, "")); return `${numberWords(n)} dollar${n === 1 ? "" : "s"}${c && +c ? ` and ${numberWords(+c)} cent${+c === 1 ? "" : "s"}` : ""}`; })
    .replace(/(\d)\s*%/g, "$1 percent")
    .replace(/(\d)\s*°\s*([CF])\b/g, (_, d, u) => `${d} degrees ${u === "C" ? "Celsius" : "Fahrenheit"}`)
    .replace(/(\d)°/g, "$1 degrees")
    .replace(/\b(1[5-9]\d\d|20\d\d)\b(?![\d,.])/g, (y) => yearWords(+y))
    .replace(/\b(\d+)(st|nd|rd|th)\b/g, (_, d) => ordinal(+d))
    .replace(/\d[\d,]*(\.\d+)?/g, (v) => numberWords(Number(v.replace(/,/g, ""))));
}
function ordinal(n) {
  const w = numberWords(n);
  const irr = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" };
  const m = /(\w+)$/.exec(w);
  const last = m[1];
  const o = irr[last] || (last.endsWith("y") ? last.slice(0, -1) + "ieth" : last + "th");
  return w.slice(0, -last.length) + o;
}

// The wake word's second check (assistant.mjs verifyWake, board #37): whisper's text of the 2.5 s around a hit. Rejects
// only known confusables, measured 2026-11-04 on 250 near-miss phrases (port/logs/day/media-1104.md 33): no wake word
// heard at all, or "ok(ay) computer". Silence or nothing heard never rejects (a far, quiet voice).
const WAKE_WORD = { hey_computer: /\bcomputers?\b/i, computer: /\bcomputers?\b/i, hey_ovaltine: /\b(ovaltine|oval ?teen|oval ?tine|ovaltene)\b/i, hey_phone: /\bphone\b/i };
const CONFUSABLE = /\b(ok|okay)\b[\s,.!-]*computer\b/i;
// The named wake word (board #122): "Hey <name>" or "OK <name>", the name the owner chose. Whisper's text of the wake
// clip must hold the name's last word (a plural too); "OK <name>" is a wake here, not a near miss.
// The name's words as whisper writes them: accents off, apostrophes dropped, hyphens split ("D'Arcy" -> "darcy", "José"
// -> "jose"); the text is matched the same way.
const plainWords = (s) => String(s || "").normalize("NFD").replace(/\p{M}+/gu, "").replace(/['\u2019]/g, "").replace(/-/g, " ")
  .toLowerCase().replace(/[^a-z ]+/g, " ").split(/\s+/).filter(Boolean);
// lead: the name must come right after a lead word as whisper writes it ("hey", "hay", "pay", "ok", "a"...), for names
// that are everyday words and wake only with Hey or OK (assistant.mjs: not Computer, whose check was measured without
// it): "the agent called me back" holds "agent" but is not a wake (2026-11-18, synthetic near misses).
export function wakeHeardName(name, text, { lead = false } = {}) {
  const t = plainWords(text).join(" ");
  if (!t) return true;
  const last = plainWords(name || "Agent").pop();
  if (!last) return true;
  if (lead) return new RegExp(`\\b(?:hey|hay|hei|hi|pay|a|eh|ok|okay|o k|k)\\s+(?:[a-z]+\\s+){0,2}${last}s?\\b`, "i").test(t);
  return new RegExp(`\\b${last}s?\\b`, "i").test(t);
}

export function wakeHeard(phrase, text) {
  const t = String(text || "").trim();
  if (!t) return true;
  const want = WAKE_WORD[phrase];
  if (want && !want.test(t)) return false;
  return !CONFUSABLE.test(t);
}

// Only the active phrase's words, only at the start: "Computer, what's the weather?" -> "what's the weather?" for
// "Hey Computer"; "computers are great" stays. Used on wake sessions, whose pre-roll may hold the wake word's tail.
// A follow-up (the 6 s listen after an answer, or a barge-in) that starts with the wake phrase is a new request
// (owner, 2026-11-08: "each hey computer starts fresh"). Stricter than dropWakePhrase: only the usual heard forms of the
// lead word ("hey", "hay", "pay", "a", "okay"), or the last wake word alone with a pause after it, so "the computer is
// slow" stays a follow-up.
export function startsWithWake(text, name) {
  if (!text || !name) return false;
  const words = plainWords(name);
  if (!words.length) return false;
  const last = words[words.length - 1];
  return new RegExp(`^\\s*(?:(?:hey|hay|hei|pay|a|eh|ok|okay)[\\s,.!]+${last}\\b|${last}\\s*[,.!?])`, "i").test(String(text));
}

// Endpointing: the words so far stop on a filler or on a word a sentence cannot end with, so the owner is still
// talking ("open YouTube and", "set a timer for", "um"): the assistant waits longer for the rest (assistant.mjs).
const UNFINISHED = /(?:\b(?:um+|uh+|erm|hmm|and|or|but|so|then|because|if|that|which|the|a|an|to|for|with|of|in|on|at|from|my|your|like|also|plus)|,)\s*$/i;
// After an action or a phone-use task the assistant speaks only when it has to (owner, 2026-11-08: "it talks back
// when it didn't need to": "On it, changing your wallpaper to ...", "You're back on the home screen."): when the owner
// asked a question, when the reply asks the owner something, or when it reports a failure. Otherwise a chime, and the
// result shows on screen.
// A question, so the answer is spoken. "do", "is", "are"... are a question only with a subject after them ("do I", "is
// there", "are you", "does the"): "do a search for cats on YouTube" is an order (board #141 item 8).
const SUBJ = "(?:i|you|we|they|he|she|it|there|this|that|these|those|my|your|our|their|the|any|anyone|anybody|someone|somebody|anything|[a-z]+'s)";
const ASKED = new RegExp(`^\\s*(?:what|what's|whats|who|whose|when|where|why|how|which|how's|can you tell|could you tell|tell me|read|explain|find out|check|look up)\\b|^\\s*(?:is|are|was|were|does|do|did|should|has|have)\\s+${SUBJ}\\b|\\?\\s*$|\\b(?:tell me|read (?:me|out|aloud)?|what (?:is|are|was)|how (?:many|much|tall|far|long|old)|let me know|summari[sz]e)\\b`, "i");
const TROUBLE = /\b(couldn'?t|could not|can'?t|cannot|didn'?t|did not|failed|unable|not able|wasn'?t able|isn'?t (available|installed|working)|no results?|error|went wrong|needs? you|unlock|sign in|log in|not (found|open|working))\b/i;
export function needsSpeech(request, reply) {
  const r = String(reply || "").trim();
  if (!r) return false;
  if (/\?\s*$/.test(r)) return true;                     // it asks the owner something
  if (TROUBLE.test(r)) return true;                        // something did not work
  return ASKED.test(String(request || ""));                // the owner asked a question: the answer is spoken
}

export function soundsUnfinished(text) { return !!text && UNFINISHED.test(String(text).trim()); }
// How long to wait after the last word (board #141 item 3). A command the fast path already understands is complete even
// when it ends on a word that usually means "more is coming": "turn the flashlight on", "undo that", "what's the weather
// like" waited 2.2 s (UNFINISHED has on, that, like). Not when it ends on a joiner or a preposition that wants more
// ("open settings and", "what's the weather in"). -> "quick" (QUICK_KINDS: 0.8 s), "normal" (the usual end), "hold" (2.2 s)
const STILL_GOING = /(?:\b(?:um+|uh+|erm|hmm|and|or|but|so|then|because|also|plus|in|at|for|to|from|of|with|the|a|an|my|your)|,)\s*$/i;
export function endKind(text, intent, quickKinds = new Set()) {
  const t = String(text || "").trim();
  if (!t) return "normal";
  if (intent && intent.kind !== "incomplete" && !STILL_GOING.test(t)) return quickKinds.has(intent.kind) ? "quick" : "normal";
  return soundsUnfinished(t) ? "hold" : (intent && quickKinds.has(intent.kind) ? "quick" : "normal");
}

export function dropWakePhrase(text, name) {
  if (!text || !name) return text;
  const words = plainWords(name);
  if (!words.length) return text;
  // The lead word as heard, not as written: whisper writes "Hey computer" as "Pay computer" or "Hay computer" (bench,
  // 2026-11-07), so any one short word before the last wake word counts. Callers use this on wake sessions only, whose
  // text always starts with the wake phrase.
  const last = words[words.length - 1];
  return text.replace(new RegExp(`^\\s*(?:[a-z']{1,6}[\\s,.!]+)?${last}\\b[\\s,.!?]*`, "i"), "").trim();
}

// What the owner hears when the voice brain fails (agents.mjs voiceAsk's code). Said at once, in place of an answer.
const BRAIN_FAIL = {
  auth: "I can't reach the AI service: sign-in is missing or expired. Sign in or pick a free model in Settings, Agents.",
  quota: "You've reached the free usage limit. Pick another model in the Agents app, or sign in to OpenCode Go.",
  offline: "I'm offline, so I can't answer that. Check Wi-Fi or mobile data.",
  timeout: "The AI service isn't answering right now. Try again in a moment.",
  "not-started": "The assistant didn't start. Try again in a moment.",
};
export function brainFailSay(code) {
  return BRAIN_FAIL[code] || "Sorry, the AI service hit an error. Try again in a moment.";
}
