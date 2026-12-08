// Mobile-friendly Bookmarks page (bookmarks.html): folder browsing with breadcrumbs, live search,
// and bottom sheets to edit, delete, or add folders.
const $ = (id) => document.getElementById(id);
const list = $("list"), empty = $("empty"), crumbs = $("crumbs"), addFolderBtn = $("addfolder");
const qInput = $("q"), qClr = $("qclr");
const scrim = $("edit-scrim"), edTitle = $("ed-title"), edName = $("ed-name"), edUrl = $("ed-url");
const edDel = $("ed-del"), edCancel = $("ed-cancel"), edSave = $("ed-save");

const fav = (u) => chrome.runtime.getURL("/_favicon/?pageUrl=" + encodeURIComponent(u) + "&size=64");
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };

let curFolder = null; // null = root (combined Bookmarks Bar + Other Bookmarks)
let editItem = null;  // { mode: "edit"|"folder", node }
let timer = 0;

async function defaultParentId() {
  if (curFolder) return curFolder;
  const [root] = await chrome.bookmarks.getTree().catch(() => []);
  const first = root && root.children && root.children[0];
  return first ? first.id : "1";
}

async function buildCrumbs() {
  crumbs.textContent = "";
  if (!curFolder || qInput.value.trim()) { crumbs.hidden = true; return; }
  const chain = [];
  let id = curFolder;
  while (id && id !== "0") {
    const [n] = await chrome.bookmarks.get(id).catch(() => []);
    if (!n) break;
    chain.unshift(n);
    id = n.parentId;
  }
  const rootBtn = document.createElement("button");
  rootBtn.type = "button";
  rootBtn.className = "crumb";
  rootBtn.textContent = "Bookmarks";
  rootBtn.onclick = () => { curFolder = null; draw(); };
  crumbs.append(rootBtn);
  chain.forEach((n, idx) => {
    const sep = document.createElement("span");
    sep.className = "sep";
    sep.textContent = "›";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "crumb" + (idx === chain.length - 1 ? " cur" : "");
    b.textContent = n.title || "Folder";
    if (idx < chain.length - 1) b.onclick = () => { curFolder = n.id; draw(); };
    crumbs.append(sep, b);
  });
  crumbs.hidden = false;
}

function makeFolderRow(f) {
  const row = document.createElement("div");
  row.className = "row";
  const b = document.createElement("button");
  b.type = "button";
  b.className = "main";
  const count = Array.isArray(f.children) ? f.children.length : null;
  b.innerHTML = '<span class="ficon">▸</span><span class="rt"><span class="t"></span><span class="meta"></span></span>';
  b.querySelector(".t").textContent = f.title || "Folder";
  b.querySelector(".meta").textContent = count === null ? "Folder" : `${count} item${count === 1 ? "" : "s"}`;
  b.onclick = () => { curFolder = f.id; draw(); };
  row.append(b);
  // Don't allow deleting Chromium's top-level built-in roots (parentId === "0")
  if (f.parentId && f.parentId !== "0") {
    const m = document.createElement("button");
    m.type = "button";
    m.className = "more";
    m.textContent = "⋯";
    m.setAttribute("aria-label", "Edit folder");
    m.onclick = () => openEdit(f);
    row.append(m);
  }
  return row;
}

function makeBookmarkRow(bm) {
  const row = document.createElement("div");
  row.className = "row";
  const a = document.createElement("a");
  a.className = "main";
  a.href = bm.url;
  a.innerHTML = '<img alt=""><span class="rt"><span class="t"></span><span class="meta"></span></span>';
  a.querySelector("img").src = fav(bm.url);
  const hn = host(bm.url);
  a.querySelector(".t").textContent = bm.title || hn || bm.url;
  a.querySelector(".meta").textContent = hn;
  const m = document.createElement("button");
  m.type = "button";
  m.className = "more";
  m.textContent = "⋯";
  m.setAttribute("aria-label", "Edit bookmark");
  m.onclick = () => openEdit(bm);
  row.append(a, m);
  return row;
}

function appendSection(title, nodes, isFolder) {
  if (!nodes.length) return;
  if (title) {
    const h = document.createElement("h2");
    h.className = "sec";
    h.textContent = title;
    list.append(h);
  }
  const card = document.createElement("div");
  card.className = "card";
  for (const n of nodes) card.append(isFolder ? makeFolderRow(n) : makeBookmarkRow(n));
  list.append(card);
}

async function draw() {
  const q = qInput.value.trim();
  qClr.hidden = !q;
  await buildCrumbs();
  list.textContent = "";

  if (q) {
    const hits = (await chrome.bookmarks.search(q).catch(() => [])).filter((b) => b.url);
    appendSection("", hits, false);
    empty.textContent = "No matching bookmarks";
    empty.hidden = hits.length > 0;
    return;
  }

  const folders = [], links = [];
  if (!curFolder) {
    const [root] = await chrome.bookmarks.getTree().catch(() => []);
    for (const top of (root && root.children) || []) {
      for (const ch of top.children || []) {
        if (ch.url) links.push(ch);
        else folders.push(ch);
      }
    }
  } else {
    const [sub] = await chrome.bookmarks.getSubTree(curFolder).catch(() => []);
    if (!sub) { curFolder = null; return draw(); }
    for (const ch of sub.children || []) {
      if (ch.url) links.push(ch);
      else folders.push(ch);
    }
  }

  appendSection(folders.length && links.length ? "Folders" : "", folders, true);
  appendSection(folders.length && links.length ? "Bookmarks" : "", links, false);
  empty.textContent = curFolder ? "This folder is empty" : "No bookmarks yet";
  empty.hidden = folders.length > 0 || links.length > 0;
}

function openEdit(node) {
  const isFolder = !node.url;
  editItem = { mode: "edit", node, isFolder };
  edTitle.textContent = isFolder ? "Edit folder" : "Edit bookmark";
  edName.value = node.title || "";
  edUrl.value = node.url || "";
  edUrl.hidden = isFolder;
  edDel.hidden = false;
  edSave.textContent = "Save";
  scrim.hidden = false;
  edName.focus();
}

function openNewFolder() {
  editItem = { mode: "folder" };
  edTitle.textContent = "New folder";
  edName.value = "";
  edUrl.value = "";
  edUrl.hidden = true;
  edDel.hidden = true;
  edSave.textContent = "Create";
  scrim.hidden = false;
  edName.focus();
}

addFolderBtn.addEventListener("click", openNewFolder);
edCancel.addEventListener("click", () => { scrim.hidden = true; editItem = null; });
scrim.addEventListener("click", (e) => { if (e.target === scrim) { scrim.hidden = true; editItem = null; } });

edSave.addEventListener("click", async () => {
  if (!editItem) return;
  const title = edName.value.trim();
  if (editItem.mode === "folder") {
    if (!title) return;
    const parentId = await defaultParentId();
    await chrome.bookmarks.create({ parentId, title }).catch(() => {});
  } else {
    const changes = { title: title || editItem.node.title };
    if (!editItem.isFolder) {
      const u = edUrl.value.trim();
      if (u) changes.url = /^[a-z]+:/i.test(u) ? u : "https://" + u;
    }
    await chrome.bookmarks.update(editItem.node.id, changes).catch(() => {});
  }
  scrim.hidden = true;
  editItem = null;
  draw();
});

edDel.addEventListener("click", async () => {
  if (!editItem || editItem.mode !== "edit") return;
  const id = editItem.node.id;
  if (editItem.isFolder) await chrome.bookmarks.removeTree(id).catch(() => {});
  else await chrome.bookmarks.remove(id).catch(() => {});
  scrim.hidden = true;
  editItem = null;
  draw();
});

qInput.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(draw, 120); });
qClr.addEventListener("click", () => { qInput.value = ""; draw(); qInput.focus(); });

for (const ev of ["onCreated", "onRemoved", "onChanged", "onMoved"]) {
  chrome.bookmarks[ev].addListener(() => { clearTimeout(timer); timer = setTimeout(draw, 150); });
}
draw();
