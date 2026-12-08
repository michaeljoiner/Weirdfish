// Gmail web app (mail.google.com): hide the "Gmail is better on the app" banner. It is an install prompt for
// the Android app, which cannot run here, and Gmail draws it again on every load. Found by its text, then the
// widest ancestor that is still banner sized (under 200 px tall), so a class rename on Google's side does not
// break it. Debounced: Gmail mutates its DOM constantly, so the watch also ends: 5 s after the banner is hidden (Gmail
// sometimes swaps it once while it loads) or 30 s after the page starts, whichever is first. Before (#151) it walked
// every text node up to four times a second for as long as the tab lived.
(() => {
  const RX = /better on the app/i;
  let timer = 0, done = 0;
  const mo = new MutationObserver(() => { if (!timer) timer = setTimeout(sweep, 250); });
  const stop = () => { mo.disconnect(); clearTimeout(timer); timer = -1; };
  setTimeout(stop, 30000);

  function banner(node) {
    let best = null;
    for (let el = node.parentElement; el && el !== document.body; el = el.parentElement) {
      const r = el.getBoundingClientRect();
      if (r.height > 200) break;
      if (r.width >= innerWidth * 0.9) best = el;
    }
    return best;
  }

  function sweep() {
    timer = 0;
    if (!document.body) return;
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT,
      { acceptNode: (n) => (RX.test(n.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) });
    for (let n; (n = w.nextNode());) {
      const b = banner(n);
      if (b) {
        b.style.setProperty("display", "none", "important");
        if (!done) done = setTimeout(stop, 5000);
      }
    }
  }

  mo.observe(document.documentElement, { childList: true, subtree: true });
  sweep();
})();
