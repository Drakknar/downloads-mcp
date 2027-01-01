// Test of the MegaBasterd 2 side: a profile with its table layout (transfer_store.cpp, schema 4), a fake Docker API
// and a stand-in for its watch folder reader. Run with Node 22.13+: node test/megabasterd2.test.js.
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const { DatabaseSync } = require("node:sqlite");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "downloads-mcp-mb2-"));
const home = path.join(ROOT, "mb");
const output = path.join(ROOT, "out");
const data = path.join(home, "xdg/data/MegaBasterd/MegaBasterd 2");
const confDir = path.join(home, "xdg/config/MegaBasterd");
const conf = path.join(confDir, "MegaBasterd 2.conf");
const dbFile = path.join(data, "transfer-history.sqlite3");
const inbox = path.join(home, "mcp-links");
[data, confDir, output].forEach((d) => fs.mkdirSync(d, { recursive: true }));

const box = { running: true, started: new Date(Date.now() - 3600e3).toISOString() };
const calls = [];
const docker = http.createServer((req, res) => {
  const m = /^\/containers\/megabasterd\/(json|stop|start)/.exec(req.url);

  if (!m) {
    res.statusCode = 404;
  } else if (m[1] === "json") {
    res.write(JSON.stringify({ State: { Status: box.running ? "running" : "exited", Running: box.running, StartedAt: box.started } }));
  } else {
    calls.push(m[1]);
    box.running = m[1] === "start";
    res.statusCode = 204;
  }

  res.end();
});

const id = (n) => String(n).padStart(32, "0").split("").reverse().join("");
const now = Math.floor(Date.now() / 1000);
const d = new DatabaseSync(dbFile);
d.exec(`
  CREATE TABLE terminal_transfer (sequence INTEGER PRIMARY KEY, transfer_id TEXT UNIQUE NOT NULL, finished_at INTEGER NOT NULL, direction INTEGER NOT NULL, outcome INTEGER NOT NULL, bytes INTEGER NOT NULL, file_name TEXT NOT NULL) STRICT;
  CREATE TABLE queued_download (sequence INTEGER PRIMARY KEY, transfer_id TEXT UNIQUE NOT NULL, destination TEXT, state INTEGER NOT NULL, route INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0, prioritized INTEGER NOT NULL DEFAULT 0) STRICT;
  CREATE TABLE download_target (transfer_id TEXT PRIMARY KEY, destination TEXT NOT NULL, route INTEGER NOT NULL) STRICT;
  CREATE TABLE history_location (transfer_id TEXT PRIMARY KEY, destination TEXT NOT NULL) STRICT;
  CREATE TABLE queued_partial (transfer_id TEXT PRIMARY KEY, resume_id TEXT NOT NULL UNIQUE) STRICT;
  CREATE TABLE result_partial (transfer_id TEXT PRIMARY KEY, resume_id TEXT NOT NULL UNIQUE, discard INTEGER NOT NULL) STRICT;
  CREATE TABLE queued_folder (transfer_id TEXT PRIMARY KEY, folder TEXT NOT NULL) STRICT;
  CREATE TABLE partial_folder (transfer_id TEXT PRIMARY KEY, folder TEXT NOT NULL) STRICT;
  CREATE TABLE queued_frozen (transfer_id TEXT PRIMARY KEY) STRICT;
  CREATE TABLE download_wait (scope TEXT PRIMARY KEY NOT NULL, status INTEGER NOT NULL, until_ms INTEGER NOT NULL, attempts INTEGER NOT NULL);
  CREATE TABLE result_hidden (transfer_id TEXT PRIMARY KEY, in_queue INTEGER NOT NULL DEFAULT 0, in_history INTEGER NOT NULL DEFAULT 0) STRICT;
  PRAGMA user_version = 4;`);
const result = (n, direction, outcome, bytes, name) => {
  d.prepare("INSERT INTO terminal_transfer (transfer_id, finished_at, direction, outcome, bytes, file_name) VALUES (?,?,?,?,?,?)").run(id(n), now - 100 + n, direction, outcome, bytes, name);
  d.prepare("INSERT INTO download_target VALUES (?,?,0)").run(id(n), `/output/set/${name}`);
};
const queued = (n, name, state = 1, held = 0) => d.prepare("INSERT INTO queued_download (transfer_id, destination, state, held) VALUES (?,?,?,?)").run(id(n), state === 2 ? null : `/output/${name}`, state, held);
const part = (dir, resume, bytes, ageMs = 0) => {
  const p = path.join(dir, `.megabasterd2-${resume}.mctemp`);
  fs.mkdirSync(p, { recursive: true });
  const f = path.join(p, "sdk.part");
  fs.writeFileSync(f, Buffer.alloc(bytes));
  fs.utimesSync(f, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));
};
result(1, 0, 0, 7, "done.bin");
result(2, 0, 1, 2048, "broken.bin");
result(3, 1, 0, 9, "upload.bin");
result(4, 0, 0, 9, "dismissed.bin");
result(5, 0, 0, 9, "moved-away.bin");
d.prepare("INSERT INTO result_hidden VALUES (?,1,0)").run(id(4));
d.prepare("INSERT INTO result_partial VALUES (?,?,0)").run(id(2), "r2");
fs.mkdirSync(path.join(output, "set"));
fs.writeFileSync(path.join(output, "set", "done.bin"), "1234567");
part(path.join(output, "set"), "r2", 1024, 3600e3);
queued(11, "active.bin");
queued(12, "held.bin", 1, 1);
queued(13, "next.bin");
queued(14, "", 2);
queued(15, "other-temp.bin");
d.prepare("INSERT INTO queued_partial VALUES (?,?)").run(id(11), "q11");
d.prepare("INSERT INTO queued_partial VALUES (?,?)").run(id(15), "q15");
d.prepare("INSERT INTO queued_folder VALUES (?,?)").run(id(15), "/config/tmp");
part(output, "q11", 3072);
part(path.join(home, "tmp"), "q15", 512, 3600e3);
fs.writeFileSync(path.join(data, "desktop.version"), "1870/1.0.36");
fs.writeFileSync(conf, "[desktop]\nclipboard=true\n\n[other]\nwatchPath=/nope\n");

const fileLink = "https://mega.nz/file/AAAA1111#KEY_one-1";
const folderLink = "https://mega.nz/folder/FFFF2222#KEYtwo";
const setWatch = (folder, enabled = true) => fs.writeFileSync(conf, `[desktop]\nwatchEnabled=${enabled}\nwatchPath=${folder}\nwatchSeconds=10\n`);

(async () => {
  await new Promise((r) => docker.listen(0, r));
  Object.assign(process.env, {
    DOCKER_HOST_URL: `http://127.0.0.1:${docker.address().port}`,
    MB_PATHS: `/config=${home},/output=${output}`,
    MB_STATE_FILE: path.join(ROOT, "state.json"),
    OWNER_UID: String(process.getuid?.() ?? 0),
    OWNER_GID: String(process.getgid?.() ?? 0),
  });
  const mb = require("../lib/megabasterd");
  const step = (s) => console.log("ok -", s);
  const byName = (s, n) => s.downloads.find((x) => x.name === n);

  let s = await mb.status();
  assert.strictEqual(s.version, "1.0.36");
  assert.deepStrictEqual(s.downloads.map((x) => x.name), ["active.bin", "held.bin", "next.bin", "other-temp.bin", "moved-away.bin", "broken.bin", "done.bin"]);
  assert.deepStrictEqual([byName(s, "active.bin").state, byName(s, "active.bin").on_disk], ["downloading", "3.0 KB"]);
  assert.match(byName(s, "held.bin").state, /^stopped \(paused/);
  assert.strictEqual(byName(s, "next.bin").state, "queued");
  assert.deepStrictEqual([byName(s, "other-temp.bin").state, byName(s, "other-temp.bin").on_disk], ["waiting", "512 B"], "own temporary folder");
  assert.deepStrictEqual([byName(s, "done.bin").state, byName(s, "done.bin").file, byName(s, "done.bin").note], ["finished", "/output/set/done.bin", undefined]);
  assert.match(byName(s, "moved-away.bin").note, /no longer there/);
  assert.deepStrictEqual([byName(s, "broken.bin").state, byName(s, "broken.bin").partial_data], ["failed", "1.0 KB"]);
  assert.deepStrictEqual(s.counts, { finished: 2, failed: 1, downloading: 1, stopped: 1, queued: 1, waiting: 1 });
  assert.strictEqual(s.mega_quota_wait_until, undefined);
  assert.match(s.adding_links, /^off/);
  assert.ok(!byName(await mb.status({ include_finished: false }), "done.bin"));
  assert.strictEqual((await mb.status({ max_items: 2 })).more_items_not_shown, 5);
  d.prepare("INSERT INTO download_wait VALUES ('x',509,?,1)").run(Date.now() + 60000);
  assert.ok((await mb.status()).mega_quota_wait_until);
  step("status");

  await assert.rejects(mb.add({ links: [fileLink] }), /watch folder, which is off.*\/config\/mcp-links/s);
  assert.ok(fs.statSync(inbox).isDirectory(), "folder ready to be picked");
  setWatch("/config/mcp-links", false);
  await assert.rejects(mb.add({ links: [fileLink] }), /which is off/);
  setWatch("/elsewhere");
  await assert.rejects(mb.add({ links: [fileLink] }), /not reachable/);
  step("add explains the one-time setup");

  setWatch("/config/mcp-links");
  await assert.rejects(mb.add({ links: ["https://x.com/a"] }), /No MEGA link/);
  await assert.rejects(mb.add({ links: [fileLink], start: false }), /Nothing was added/);
  assert.deepStrictEqual(fs.readdirSync(inbox), []);
  let r = await mb.add({ links: [fileLink, "mega.nz/#!AAAA1111!KEY_one-1", folderLink, `${folderLink}/folder/SUB1`, "https://x.com/a"] });
  assert.strictEqual(r.added.length, 3, "two spellings of a link are one");
  assert.deepStrictEqual(r.refused, ["https://x.com/a"]);
  const files = fs.readdirSync(inbox);
  assert.ok(files.every((n) => /^mcp-[0-9a-f]{10}\.txt$/.test(n)), "no temporary file left");
  assert.deepStrictEqual(files.map((n) => fs.readFileSync(path.join(inbox, n), "utf-8")).sort(), [`${fileLink}\n`, `${folderLink}\n`, `${folderLink}/folder/SUB1\n`].sort());
  assert.deepStrictEqual(calls, [], "no restart");
  assert.strictEqual((await mb.add({ links: [fileLink] })).already_there.length, 1);
  step("add through the watch folder");

  const mine = `W${files[0].slice(4, 14)}`;
  const old = new Date(Date.now() - 600e3);
  fs.utimesSync(path.join(inbox, files[0]), old, old);
  fs.writeFileSync(path.join(inbox, "users-own.txt"), "x");
  s = await mb.status();
  assert.strictEqual(s.links_waiting.length, 3, "only files of this server");
  assert.strictEqual(s.links_waiting.find((x) => x.id === mine).state, "not accepted");
  assert.strictEqual(s.links_waiting.filter((x) => x.state === "waiting to be read").length, 2);
  assert.ok(!JSON.stringify(s).includes("KEY_one"), "keys are not echoed");
  await assert.rejects(mb.remove({ ids: [mine, "W0000000000"] }), /Nothing was removed/);
  await assert.rejects(mb.remove({ ids: [s.downloads[0].id] }), /in its window/);
  await assert.rejects(mb.remove({ remove_finished: true }), /in its window/);
  assert.strictEqual(fs.readdirSync(inbox).length, 4);
  assert.deepStrictEqual((await mb.remove({ ids: [mine] })).removed, [{ id: mine }]);
  assert.ok(!fs.existsSync(path.join(inbox, files[0])) && fs.existsSync(path.join(inbox, "users-own.txt")));
  step("links not taken yet: shown, taken back");

  await assert.rejects(mb.stop({ ids: [s.downloads[0].id] }), /use its window/);
  await assert.rejects(mb.start({ ids: [s.downloads[0].id] }), /use its window/);
  assert.strictEqual((await mb.stop({})).stopped, "all");
  s = await mb.status();
  assert.match(byName(s, "active.bin").state, /MegaBasterd is stopped/);
  assert.match((await mb.add({ links: [fileLink, folderLink], start: false })).note, /when it starts/);
  assert.strictEqual(box.running, false);
  assert.strictEqual((await mb.start({})).started, "all");
  await mb.stop({});
  await mb.add({ links: ["https://mega.nz/file/BBBB3333#K3"] });
  assert.deepStrictEqual(calls, ["stop", "start", "stop", "start"]);
  step("start/stop the container");

  d.exec("PRAGMA user_version = 5");
  await assert.rejects(mb.status(), /schema 5.*needs an update/s);
  d.exec("PRAGMA user_version = 4");
  // Back on version 8: its database is the newer one.
  const v8 = path.join(home, "MegaBasterd", ".megabasterd8.61");
  fs.mkdirSync(v8, { recursive: true });
  const o = new DatabaseSync(path.join(v8, "megabasterd.db"));
  o.exec("CREATE TABLE downloads(url TEXT, email TEXT, path TEXT, filename TEXT, filekey TEXT, filesize INT, filepass TEXT, filenoexpire TEXT, custom_chunks_dir TEXT); CREATE TABLE downloads_queue(url TEXT); CREATE TABLE settings(key TEXT, value TEXT);");
  o.close();
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(v8, "megabasterd.db"), later, later);
  s = await mb.status();
  assert.deepStrictEqual([s.version, s.downloads], [undefined, []]);
  fs.utimesSync(path.join(v8, "megabasterd.db"), old, old);
  assert.strictEqual((await mb.status()).version, "1.0.36");
  step("schema check and version choice");

  d.close();
  docker.close();
  docker.closeAllConnections();
  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log("ALL OK");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
