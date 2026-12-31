import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { checkoutArgs, checkoutGit, initCheckoutGit } from "./worktree.mjs";

const run = promisify(execFile);
async function git(cwd, ...args) {
  const job = run(checkoutGit(), args, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  job.child.stdin?.end();
  const { stdout } = await job;
  return stdout.trimEnd();
}

// The index header is only a sizing hint. Git still resolves every ref and
// owns checkout, branch creation, moves and removal. Unusual repos stay native.
const LARGE_CHECKOUT = 2000;
function indexEntries(root) {
  let fd;
  try {
    if (!fs.lstatSync(path.join(root, ".git")).isDirectory()) return 0;
    const index = path.join(root, ".git", "index");
    if (!fs.lstatSync(index).isFile()) return 0;
    fd = fs.openSync(index, "r");
    const buf = Buffer.alloc(12);
    return fs.readSync(fd, buf) === 12 && buf.toString("ascii", 0, 4) === "DIRC" ? buf.readUInt32BE(8) : 0;
  } catch { return 0; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function largeCheckoutSize(root) {
  const entries = indexEntries(root);
  return entries >= LARGE_CHECKOUT ? entries : 0;
}
export const largeCheckout = root => largeCheckoutSize(root) > 0;

// Reserve the extra workers for a single foreground checkout. Concurrent
// dispatches and speculative copies keep the normal per-lane limit.
let activeAdds = 0;
export async function coldCheckoutWorkers(root, entries) {
  if (entries < LARGE_CHECKOUT) return 4;
  if (entries < 8000) return 6;
  // Only use a completed pack/index pair as a sizing hint. Ignore temporary
  // packs, directories and symlinks. Git alone interprets the object data.
  if (process.platform === "darwin") {
    try {
      const files = await fs.promises.readdir(path.join(root, ".git", "objects", "pack"), { withFileTypes: true });
      const names = new Set(files.filter(file => file.isFile()).map(file => file.name));
      for (const name of names) {
        if (/^pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.pack$/.test(name) && names.has(name.slice(0, -4) + "idx")) {
          return 6;
        }
      }
    } catch { /* Unknown layout: keep the existing large checkout limit. */ }
  }
  return 10;
}

async function addTree(root, { detached, workers, compress }, ...args) {
  const limit = detached || activeAdds ? 4 : workers;
  activeAdds++;
  try {
    const flags = detached ? ["-c", "core.hooksPath=" + os.devNull] : [];
    // Prefix compression reduces the new worktree's index writes. Keep
    // the parent index untouched and respect explicit environment settings.
    if (compress) flags.push("-c", "index.version=4");
    await git(root, ...flags, ...checkoutArgs(limit), ...args);
  } finally { activeAdds--; }
}

// Git returns 1 specifically for a missing config key. Preserve configured
// formats (including older clients) and fall back to Git on probe errors.
async function canCompressIndex(root) {
  if (process.env.GIT_INDEX_VERSION !== undefined) return false;
  try {
    await git(root, "config", "--get", "index.version");
    return false;
  } catch (err) { return err.code === 1 && !err.stderr; }
}

const resolveBase = (root, ref) => git(root, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
const status = dir => git(dir, "--no-optional-locks", "status", "--porcelain=v2", "--branch",
  "--no-ahead-behind", "--ignored", "-uall", "--ignore-submodules=none");
const identity = dir => {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw Error("工作区目录无效");
  return stat.dev + ":" + stat.ino;
};

// Roll back only an unchanged, newly created task branch. If someone wrote
// to it while Git was running, preserve their work for inspection.
export async function discardCheckout(root, { branch, worktreePath, commit }) {
  try {
    if (!commit || await status(worktreePath) !== "# branch.oid " + commit + "\n# branch.head " + branch) return;
    await git(root, "worktree", "remove", worktreePath);
    await git(root, "update-ref", "-d", "refs/heads/" + branch, commit);
  } catch { /* Never force-remove a task worktree. */ }
}

function owned(slot) {
  try {
    return identity(slot.dir) === slot.identity &&
      fs.readFileSync(path.join(slot.dir, ".git"), "utf8") === slot.link;
  } catch { return false; }
}

async function eligible(root, commit, current) {
  // Do not execute a project's checkout hooks or materialize filtered files
  // speculatively. Keep sparse and nested checkouts on the ordinary path.
  const config = await git(root, "config", "--list", "--name-only");
  if (!current()) return false;
  if (/^(core\.(hookspath|sparsecheckout|attributesfile|fsmonitor)|extensions\.worktreeconfig|remote\..+\.promisor)$/im.test(config)) return false;
  for (const file of ["info/attributes", "hooks/post-checkout", "hooks/reference-transaction", "hooks/post-index-change"]) {
    if (fs.existsSync(path.join(root, ".git", file))) return false;
  }
  const tree = await git(root, "ls-tree", "-rlz", commit);
  if (!current()) return false;
  const disk = await fs.promises.statfs(root);
  if (!current()) return false;
  const budget = Math.min(1024 ** 3, (disk.bavail * disk.bsize) / 8);
  let bytes = 0;
  for (const entry of tree.split("\0")) {
    if (!entry) continue;
    const [meta, ...name] = entry.split("\t");
    const size = Number(meta.split(" ").at(-1));
    if (!Number.isFinite(size) || path.posix.basename(name.join("\t")) === ".gitattributes") return false;
    bytes += Math.max(size, disk.bsize);
    if (bytes > budget) return false;
  }
  return true;
}

// No task branch, run or checkpoint is created by warming. Keep detached
// copies in private temporary directories, outside all registered projects.
export function createCheckoutCache({ ttlMs = 90_000, limit = 2 } = {}) {
  initCheckoutGit();
  const slots = new Map(), pending = new Set(), foreground = new Set();
  let closed = false;
  function track(promise, set = pending) {
    set.add(promise);
    const done = () => set.delete(promise);
    promise.then(done, done);
    return promise;
  }

  // The initial sample can outlast its checkout. Only speculative writes
  // wait for foreground reads, never the dispatch that a read may await.
  const prioritize = promise => track(promise, foreground);

  function remove(slot) {
    clearTimeout(slot.timer);
    clearTimeout(slot.refresh);
    if (slots.get(slot.root) === slot) slots.delete(slot.root);
    if (!slot.cleanup) slot.cleanup = track((async () => {
      await slot.ready;
      await slot.refreshing;
      if (!slot.dir) return;
      // Only discard our private detached copy. Never force-remove an
      // adopted path, a substituted directory or a user-created branch.
      if (slot.created && owned(slot) &&
          (await git(slot.dir, "rev-parse", "--abbrev-ref", "HEAD")) === "HEAD") {
        await git(slot.root, "worktree", "remove", "--force", slot.dir);
      }
      if (!slot.created && identity(slot.dir) === slot.identity) await fs.promises.rmdir(slot.dir);
    })().catch(() => {}));
    return slot.cleanup;
  }

  function touch(slot) {
    slots.delete(slot.root);
    slots.set(slot.root, slot);
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => remove(slot), ttlMs);
    slot.timer.unref();
  }

  function warm(root, ref) {
    if (closed || !largeCheckout(root)) return;
    const previous = slots.get(root);
    if (previous?.ref === ref) {
      touch(previous);
      if (!previous.created) return previous.ready;
      // A merge may have advanced the same branch since the last visit.
      // Rebuild in the background only while this copy is still unclaimed.
      previous.rechecking ??= track(resolveBase(root, ref)).then(commit => {
        if (slots.get(root) !== previous) return false;
        if (previous.commit === commit && owned(previous)) return true;
        remove(previous);
        return warm(root, ref) ?? false;
      }).catch(() => false).finally(() => { previous.rechecking = null; });
      return previous.rechecking;
    }
    if (previous) remove(previous);
    if (pending.size >= limit * 2) return;
    if (slots.size >= limit) {
      const oldest = [...slots.values()].find(item => item.created);
      if (!oldest) return;
      remove(oldest);
    }
    const slot = { root, ref };
    const current = () => slots.get(root) === slot;
    touch(slot);
    slot.ready = track((async () => {
      // A selection timer can fire during a cold dispatch, even for another
      // project on the same disk. Defer pack reads and speculative writes.
      // An unstarted slot is always cancellable and never joined by checkout.
      while (current() && foreground.size) await Promise.allSettled(foreground);
      if (!current()) return false;
      const tmp = fs.realpathSync(os.tmpdir());
      if (fs.statSync(tmp).dev !== fs.statSync(root).dev) return false;
      slot.commit = await resolveBase(root, ref);
      if (!current() || !await eligible(root, slot.commit, current)) return false;
      slot.dir = await fs.promises.mkdtemp(path.join(tmp, "ps-checkout-"));
      slot.identity = identity(slot.dir);
      // A dispatch may have arrived during ls-tree or mkdtemp. Do not mark
      // this slot started until the native add can run immediately.
      while (current() && foreground.size) await Promise.allSettled(foreground);
      if (!current()) return false;
      slot.started = true;
      await addTree(root, { detached: true }, "--detach", slot.dir, slot.commit);
      slot.link = fs.readFileSync(path.join(slot.dir, ".git"), "utf8");
      slot.created = true;
      return true;
    })().catch(() => false));
    slot.ready.then(ok => {
      if (!ok) return void remove(slot);
      if (!current()) return;
      // Git can reread every blob if index and file mtimes fall in the
      // same second. Refresh just after the next second boundary so a quick
      // second dispatch is less likely to wait behind this index write.
      slot.refresh = setTimeout(async () => {
        // A refresh can read every blob and rewrite the full index. Don't
        // block a foreground checkout or refresh a copy already claimed.
        while (current() && foreground.size) await Promise.allSettled(foreground);
        if (!current() || !owned(slot)) return;
        slot.refreshing = git(slot.dir, "-c", "core.hooksPath=" + os.devNull, "update-index", "--refresh", "--force-write-index").catch(() => {});
      }, 1050 - (Date.now() % 1000));
      slot.refresh.unref();
    });
    return slot.ready;
  }

  async function checkout({ root, ref, branch, worktreePath, entries, onColdStart }, validate) {
    const parent = path.dirname(worktreePath);
    const prepareTarget = () => {
      validate();
      fs.mkdirSync(parent, { recursive: true });
      if (fs.realpathSync(parent) !== parent || fs.existsSync(worktreePath)) {
        throw Object.assign(Error("隔离工作区已存在或路径已重定向"), { statusCode: 409 });
      }
    };
    const slot = slots.get(root);
    if (slot) {
      slots.delete(root);
      clearTimeout(slot.timer);
      clearTimeout(slot.refresh);
    }
    let adopted = false;
    try {
      // A click during eligibility checks takes priority. Only join a copy
      // if Git is already writing it, never queue behind ls-tree or statfs.
      if (slot?.started && slot.ref === ref && await slot.ready) {
        await slot.refreshing;
        const [state, current] = owned(slot) ? await Promise.all([
          status(slot.dir).catch(() => ""), resolveBase(root, ref),
        ]) : [];
        if (current === slot.commit && state === "# branch.oid " + current + "\n# branch.head (detached)") {
          prepareTarget();
          await git(root, "worktree", "move", slot.dir, worktreePath);
          if (identity(worktreePath) !== slot.identity) throw Error("预热目录已被替换");
          adopted = true;
          try {
            await git(worktreePath, "switch", "-q", "-c", branch);
          } catch (err) {
            await git(root, "worktree", "remove", worktreePath).catch(() => {});
            throw err;
          }
          return { branch, worktreePath, commit: slot.commit, warm: true };
        }
      }
    } finally {
      if (slot && !adopted) remove(slot);
    }
    const size = entries ?? largeCheckoutSize(root);
    const [commit, compress, workers] = await Promise.all([
      resolveBase(root, ref), size > 0 && canCompressIndex(root), coldCheckoutWorkers(root, size),
    ]);
    prepareTarget();
    const added = addTree(root, { workers, compress }, "-b", branch, worktreePath, commit);
    // Git is already running. A progress listener must never strand its tree.
    try { onColdStart?.(); } catch { /* advisory only */ }
    await added;
    return { branch, worktreePath, commit, warm: false };
  }

  return { warm, protectSelection: prioritize,
    checkout: (config, validate) => track(prioritize(checkout(config, validate))),
    async dispose() {
      closed = true;
      for (const slot of slots.values()) remove(slot);
      // A checkout finishing during shutdown can enqueue its own cleanup.
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}
