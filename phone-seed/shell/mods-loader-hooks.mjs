// The load hook of the server's mods loader (#274, shell/mods-loader.mjs, docs/MODS-V2.md "Patch mods" level B).
// It hands node the built source of a patched shell module while the module's URL stays the stock path, so relative
// imports and import.meta.url do not change. Stock, on the deny list (shell/modpatch.mjs DENY): no patch reaches it.
// Used in-thread through module.registerHooks or off-thread through module.register (initialize, then load).

let files = new Map();   // file URL of the stock path -> built source

const bare = (url) => { const i = url.search(/[?#]/); return i < 0 ? url : url.slice(0, i); };
const formatOf = (url) => (bare(url).endsWith(".json") ? "json" : "module");

export function setFiles(map) { files = new Map(Object.entries(map || {})); }

// node's off-thread hooks (module.register): the data is {files: {url: source}}
export function initialize(data) { setFiles(data && data.files); }

function hit(url) {
  if (!files.size || !url.startsWith("file:")) return null;
  const src = files.get(bare(url));
  return src == null ? null : { format: formatOf(url), source: src, shortCircuit: true };
}

// the same function for both: in-thread (module.registerHooks, nextLoad is synchronous) and off-thread
// (module.register, nextLoad returns a promise, which node awaits)
export function load(url, context, nextLoad) { return hit(url) || nextLoad(url, context); }
