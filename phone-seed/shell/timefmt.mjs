// Times in the server's own text (notifications, calendar lines, the assistant's time card), 12 or 24-hour as
// Settings > Date & time asks (appearance.clock24, #150). The pages' twin is shell/ui/timefmt.js, the apps' PK.time.
import { settings } from "./util.mjs";

const pad = (n) => String(n).padStart(2, "0");
export const is24 = () => (settings.appearance || {}).clock24 === true;
export const time = (t) => {
  const d = t instanceof Date ? t : new Date(t);
  return is24() ? pad(d.getHours()) + ":" + pad(d.getMinutes()) : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
};
