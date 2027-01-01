// MegaBasterd's paths ↔ this container's mounts of the same folders (MB_PATHS).
const fs = require("fs");
const path = require("path");
const { config } = require("./config");

function toLocal(p) {
  const n = path.posix.normalize(String(p || ""));

  for (const m of config.mb.paths) {
    if (n === m.path || n.startsWith(`${m.path}/`)) {
      return path.join(m.local, n.slice(m.path.length));
    }
  }

  return null; // not mounted here
}

function toContainer(local) {
  for (const m of config.mb.paths) {
    const rel = path.relative(m.local, local);

    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return path.posix.join(m.path, rel.split(path.sep).join("/"));
    }
  }

  return null;
}

function stat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

module.exports = { toLocal, toContainer, stat };
