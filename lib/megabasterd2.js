// MegaBasterd 2 (C++/Qt rewrite). It has no remote API either, and its links live in the system credential vault, so
// the database can't be used to add anything. Its supported hand-over is the watch folder (Settings → Downloads →
// "Watch a folder for TXT files with download links"): it takes each .txt and moves it to processed/ once every link
// in it is queued. Status is read from its transfer database (read-only) and the partial files on disk.
// Pausing, resuming or removing single items is only possible in its window.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const docker = require("./docker");
const fmt = require("./format");
const megafolder = require("./megafolder");
const { config, StepError } = require("./config");
const { toLocal, stat } = require("./mbpaths");

const NAME = () => config.mb.container;
const SCHEMA = 4; // PRAGMA user_version this was written for
const ACTIVE_MS = 90 * 1000; // partial data touched this recently = downloading
const SLOW_MS = 2 * 60 * 1000; // a link file still there this long after it should have been read = not accepted
const QUEUE = { preparing: 0, retiring: 2 };
const OUTCOME = ["finished", "failed", "cancelled"];
const OURS = /^mcp-([0-9a-f]{10})\.txt$/;

const dataDir = () => path.join(config.mb.paths[0]?.local || "", "xdg", "data", "MegaBasterd", "MegaBasterd 2");
const dbFile = () => path.join(dataDir(), "transfer-history.sqlite3");
const confFile = () => path.join(config.mb.paths[0]?.local || "", "xdg", "config", "MegaBasterd", "MegaBasterd 2.conf");

// When MegaBasterd 2 last ran here (0 = never), to tell it from an old profile left behind by version 8.
function lastUsed() {
  return Math.max(...[dbFile(), path.join(dataDir(), "desktop.version")].map((f) => stat(f)?.mtimeMs || 0));
}

function version() {
  try {
    return fs.readFileSync(path.join(dataDir(), "desktop.version"), "utf-8").trim().split("/").pop();
  } catch {
    return undefined;
  }
}

// ---- settings (QSettings INI) -------------------------------------------------------------------------------

function unquote(value) {
  const v = value.trim().replace(/^"(.*)"$/s, "$1");
  return v.replace(/\\x([0-9a-f]{1,4})|\\(.)/gi, (_, hex, c) => (hex ? String.fromCharCode(parseInt(hex, 16)) : c));
}

function watchSettings() {
  let text = "";

  try {
    text = fs.readFileSync(confFile(), "utf-8");
  } catch {}

  const found = {};
  let section = "";

  for (const line of text.split(/\r?\n/)) {
    const head = /^\[(.+)\]$/.exec(line.trim());
    const eq = line.indexOf("=");

    if (head) {
      section = head[1];
    } else if (section === "desktop" && eq > 0) {
      found[line.slice(0, eq).trim()] = unquote(line.slice(eq + 1));
    }
  }

  const folder = found.watchPath || "";
  return {
    enabled: Boolean(folder) && found.watchEnabled === "true",
    folder,
    seconds: Math.min(3600, Math.max(5, Number(found.watchSeconds) || 30)),
  };
}

const setupText = (folder) =>
  `In MegaBasterd's window open Settings → Downloads, choose ${folder} as the folder and turn on "Watch a folder for TXT files with download links".`;

// The watch folder as this container sees it, or an error that says how to set it up.
function watchFolder() {
  const w = watchSettings();

  if (!w.enabled) {
    // MegaBasterd's folder picker only takes a folder that exists.
    const local = toLocal(config.mb.watchFolder);

    if (local && !stat(local)) {
      fs.mkdirSync(local, { recursive: true });
      own(local);
    }

    throw new StepError(`MegaBasterd 2 takes links only through its watch folder, which is off. One-time setup: ${setupText(config.mb.watchFolder)}`);
  }

  const local = toLocal(w.folder);

  if (!local || !stat(local)?.isDirectory()) {
    throw new StepError(`MegaBasterd's watch folder ${w.folder} is not reachable from here (MB_PATHS: ${config.mb.paths.map((m) => m.path).join(", ")}). ${setupText(config.mb.watchFolder)}`);
  }

  return { ...w, local };
}

function own(p) {
  try {
    fs.chownSync(p, config.ownerUid, config.ownerGid);
  } catch {}
}

// ---- database -----------------------------------------------------------------------------------------------

function readDb() {
  if (!stat(dbFile())) {
    throw new StepError("MegaBasterd 2's transfer database does not exist yet: open its window once.");
  }

  const { DatabaseSync } = require("node:sqlite");
  const d = new DatabaseSync(dbFile(), { readOnly: true });

  try {
    d.exec("PRAGMA busy_timeout = 2000");
    const schema = d.prepare("PRAGMA user_version").get().user_version;

    if (schema !== SCHEMA) {
      throw new StepError(`MegaBasterd 2's database has schema ${schema}, this server knows ${SCHEMA}: downloads-mcp needs an update.`);
    }

    return {
      queue: d
        .prepare(
          `SELECT q.transfer_id id, q.destination file, q.state, q.held, f.transfer_id IS NOT NULL frozen, p.resume_id resume, t.folder temp
           FROM queued_download q LEFT JOIN queued_partial p USING (transfer_id) LEFT JOIN queued_folder t USING (transfer_id)
           LEFT JOIN queued_frozen f USING (transfer_id) WHERE q.state != ? ORDER BY q.prioritized DESC, q.sequence`,
        )
        .all(QUEUE.retiring),
      // Newest first; rows dismissed from its Downloads tab are left out.
      results: d
        .prepare(
          `SELECT r.transfer_id id, r.file_name name, r.outcome, r.bytes, r.finished_at finished, coalesce(l.destination, g.destination) file,
           p.resume_id resume, t.folder temp
           FROM terminal_transfer r LEFT JOIN download_target g USING (transfer_id) LEFT JOIN history_location l USING (transfer_id)
           LEFT JOIN result_partial p ON p.transfer_id = r.transfer_id AND p.discard = 0 LEFT JOIN partial_folder t ON t.transfer_id = r.transfer_id
           LEFT JOIN result_hidden h ON h.transfer_id = r.transfer_id
           WHERE r.direction = 0 AND coalesce(h.in_queue, 0) = 0 ORDER BY r.finished_at DESC, r.sequence DESC`,
        )
        .all(),
      waitUntil: d.prepare("SELECT max(until_ms) until FROM download_wait WHERE status = 509").get().until,
    };
  } finally {
    d.close();
  }
}

// Data kept for an unfinished download: a folder next to the target, or in the temporary folder chosen for it.
function partial(row) {
  const dir = row.resume && toLocal(row.temp || path.posix.dirname(row.file || ""));
  const out = { bytes: 0, touched: 0 };

  if (!dir) {
    return out;
  }

  try {
    const folder = path.join(dir, `.megabasterd2-${row.resume}.mctemp`);

    for (const n of fs.readdirSync(folder)) {
      const s = stat(path.join(folder, n));
      out.bytes += s ? s.size : 0;
      out.touched = Math.max(out.touched, s ? s.mtimeMs : 0);
    }
  } catch {}

  return out;
}

const idOf = (transferId) => `M${transferId.slice(0, 10)}`;
const iso = (ms) => new Date(ms).toISOString();

function queueView(row, running) {
  const p = partial(row);
  const state = row.frozen ? "stopped (frozen in its window)" : row.held ? "stopped (paused in its window)" : !running ? "stopped (MegaBasterd is stopped)" : Date.now() - p.touched < ACTIVE_MS ? "downloading" : row.state === QUEUE.preparing ? "queued (being prepared)" : p.bytes ? "waiting" : "queued";
  return fmt.clean({ id: idOf(row.id), name: path.posix.basename(row.file), state, on_disk: p.bytes ? fmt.size(p.bytes) : undefined, folder: path.posix.dirname(row.file) });
}

function resultView(row) {
  const base = { id: idOf(row.id), name: row.name, state: OUTCOME[row.outcome] || "unknown", size: fmt.size(row.bytes), finished: iso(row.finished * 1000) };

  if (row.outcome === 0) {
    const local = row.file && toLocal(row.file);
    return fmt.clean({ ...base, file: row.file, note: local && !stat(local) ? "The file is no longer there (moved, renamed or deleted)." : undefined });
  }

  const p = partial(row);
  return fmt.clean({ ...base, folder: row.file && path.posix.dirname(row.file), partial_data: p.bytes ? fmt.size(p.bytes) : undefined, note: row.resume ? "Retry in its window resumes it." : undefined });
}

// ---- links waiting in the watch folder ----------------------------------------------------------------------

function waiting(w, st) {
  const now = Date.now();
  const since = st.running ? Date.parse(st.started) || 0 : now;

  return fs
    .readdirSync(w.local)
    .filter((n) => OURS.test(n))
    .map((n) => ({ n, s: stat(path.join(w.local, n)) }))
    .filter((x) => x.s)
    .map(({ n, s }) => {
      const late = st.running && now - Math.max(s.mtimeMs, since) > w.seconds * 1000 + SLOW_MS;
      return fmt.clean({
        id: `W${OURS.exec(n)[1]}`,
        state: !st.running ? "waiting (MegaBasterd is stopped)" : late ? "not accepted" : "waiting to be read",
        added: iso(s.mtimeMs),
        note: late ? "MegaBasterd did not take this link: wrong, deleted or already queued link, a folder it cannot list, or its download account is signed out. Its window shows the error. delete_downloads with this id takes it back." : undefined,
      });
    });
}

// One spelling per link, so the same link always gets the same id.
function canonical(link) {
  const l = String(link).trim();
  const host = String.raw`^(?:https?:\/\/)?(?:www\.)?mega(?:\.co)?\.nz\/`;
  const m = new RegExp(`${host}(?:file\\/([\\w-]+)#|#!([\\w-]+)!)([\\w-]+)\\/?$`, "i").exec(l);

  if (m) {
    return `https://mega.nz/file/${m[1] || m[2]}#${m[3]}`;
  }

  const f = megafolder.parse(l);
  return f && `https://mega.nz/folder/${f.id}#${f.key}${f.file ? `/file/${f.file}` : f.sub ? `/folder/${f.sub}` : ""}`;
}

// ---- tools --------------------------------------------------------------------------------------------------

async function status({ include_finished = true, max_items = config.maxItems } = {}) {
  const st = await docker.state(NAME());
  const snap = readDb();
  const w = watchSettings();
  const local = w.enabled && toLocal(w.folder);
  const reachable = Boolean(local && stat(local)?.isDirectory());
  const links = reachable ? waiting({ ...w, local }, st) : [];
  const items = [...snap.queue.map((r) => queueView(r, st.running)), ...snap.results.filter((r) => include_finished || r.outcome !== 0).map(resultView)];
  const counts = {};

  for (const r of snap.results) {
    counts[OUTCOME[r.outcome]] = (counts[OUTCOME[r.outcome]] || 0) + 1;
  }

  for (const i of items.slice(0, snap.queue.length)) {
    const k = i.state.split(" ")[0];
    counts[k] = (counts[k] || 0) + 1;
  }

  return fmt.clean({
    client: "megabasterd",
    version: version(),
    container: st.status,
    mega_quota_wait_until: snap.waitUntil > Date.now() ? iso(snap.waitUntil) : undefined,
    counts,
    downloads: items.slice(0, max_items),
    more_items_not_shown: items.length > max_items ? items.length - max_items : undefined,
    links_waiting: links.length ? links : undefined,
    adding_links: reachable ? `on (watch folder ${w.folder}, read every ${w.seconds} s)` : `off. ${setupText(config.mb.watchFolder)}`,
    note: "MegaBasterd 2 has no remote control: single downloads are paused, resumed, retried and removed in its window. Total size and speed of a running download are only shown there.",
  });
}

async function add({ links, start = true }) {
  const good = new Map();
  const refused = [];

  for (const l of links) {
    const c = canonical(l);
    c ? good.set(crypto.createHash("sha1").update(c).digest("hex").slice(0, 10), c) : refused.push(l);
  }

  if (!good.size) {
    throw new StepError(`No MEGA link to add (refused: ${refused.join(", ")}). MegaBasterd takes MEGA file and folder links; use client jdownloader for other sites.`);
  }

  const w = watchFolder();
  const st = await docker.state(NAME());

  if (st.running && !start) {
    throw new StepError("MegaBasterd 2 is running and starts new links by itself, so start: false is not possible. Nothing was added.");
  }

  const added = [];
  const already = [];

  for (const [hash, link] of good) {
    const file = path.join(w.local, `mcp-${hash}.txt`);

    if (stat(file)) {
      already.push(`W${hash}`);
      continue;
    }

    // MegaBasterd only looks at *.txt: written under another name first, it never sees half a file.
    const tmp = path.join(w.local, `.mcp-${hash}.part`);
    fs.writeFileSync(tmp, `${link}\n`, { mode: 0o600 });
    own(tmp);
    fs.renameSync(tmp, file);
    added.push(`W${hash}`);
  }

  if (!st.running && start) {
    await docker.start(NAME());
  }

  return fmt.clean({
    client: "megabasterd",
    added: added.length ? added : undefined,
    already_there: already.length ? already : undefined,
    refused: refused.length ? refused : undefined,
    refused_note: refused.length ? "Only MEGA file and folder links; use client jdownloader for other sites." : undefined,
    folder: "MegaBasterd's own download folder (its Settings)",
    note: st.running || start
      ? `Handed over through the watch folder: MegaBasterd reads it every ${w.seconds} s, then the links show up in status as downloads (a folder link as all its files). Links it refuses stay under links_waiting.`
      : "MegaBasterd is stopped: it reads the links when it starts.",
  });
}

const noSingle = (what) =>
  new StepError(`MegaBasterd 2 cannot ${what} single downloads from outside: use its window. Without ids, start_downloads and stop_downloads start and stop the whole container.`);

async function start({ ids }) {
  if (ids?.length) {
    throw noSingle("resume");
  }

  if ((await docker.state(NAME())).running) {
    return { client: "megabasterd", note: "MegaBasterd is already running. Downloads paused in its window are resumed there." };
  }

  await docker.start(NAME());
  return { client: "megabasterd", started: "all", note: "MegaBasterd started; it resumes its saved queue." };
}

async function stop({ ids }) {
  if (ids?.length) {
    throw noSingle("pause");
  }

  if (!(await docker.state(NAME())).running) {
    return { client: "megabasterd", note: "MegaBasterd is already stopped." };
  }

  await docker.stop(NAME(), 30);
  return { client: "megabasterd", stopped: "all", note: "MegaBasterd's container is stopped. Partial downloads are kept; start_downloads resumes them." };
}

// Only links it has not taken yet can be taken back (this server's own files in the watch folder).
async function remove({ ids, remove_finished = false }) {
  const hashes = (ids || []).map((raw) => /^W([0-9a-f]{10})$/i.exec(String(raw).trim())?.[1].toLowerCase());

  if (remove_finished || !hashes.length || hashes.some((h) => !h)) {
    throw new StepError("MegaBasterd 2's downloads and history can only be removed in its window. delete_downloads takes W… ids (links_waiting in status), which it has not read yet. Nothing was removed.");
  }

  const w = watchFolder();
  const files = hashes.map((h) => ({ id: `W${h}`, file: path.join(w.local, `mcp-${h}.txt`) }));
  const gone = files.filter((f) => !stat(f.file)).map((f) => f.id);

  if (gone.length) {
    throw new StepError(`Not waiting any more: ${gone.join(", ")} (MegaBasterd has taken it, or it was already removed). Nothing was removed.`);
  }

  files.forEach((f) => fs.rmSync(f.file));
  return { client: "megabasterd", removed: files.map((f) => ({ id: f.id })) };
}

module.exports = { lastUsed, status, add, start, stop, remove };
