/**
 * Stored domain records. Validate the complete record after construction, not
 * a PATCH body. Timestamps use the UTC format emitted by Date.toISOString().
 * Additional fields are allowed for per-channel extensions.
 * Run is the isolated task run, not the transient command/AbortController.
 *
 * @typedef {object} Run
 * @property {string} id
 * @property {number} attempt
 * @property {string} clientId
 * @property {'git_worktree'|'creative_sandbox'} sandboxMode
 * @property {string} branch
 * @property {string} worktreePath
 * @property {string} baseCommit
 * @property {string[]} checkpoints
 * @property {string} startedAt
 * @property {string} [taskId]
 * @property {string} [projectId]
 * @property {number|null} [pid]
 * @property {string|null} [logPath]
 * @property {string|null} [stoppedAt]
 * @property {string|null} [stopReason]
 * @property {Delivery|null} [delivery]
 * @property {'normal'|'crazy'} [mode]
 * @property {Dispatch[]} [dispatches]
 */

/**
 * A GUI timeout can be recorded before a final result exists.
 * @typedef {object} Delivery
 * @property {string} attemptId
 * @property {string} channel
 * @property {boolean} [ok]
 * @property {boolean} [timedOut]
 * @property {boolean} [awaitingCommit]
 * @property {number} [latencyMs]
 * @property {string} [finishedAt]
 * @property {string|null} [error]
 */

/**
 * @typedef {object} TaskContract
 * @property {string} goal
 * @property {string[]} nonGoals
 * @property {string[]} allowedPaths
 * @property {string[]} forbiddenPaths
 * @property {string[]} contextFiles
 * @property {string[]} verifyCommands
 * @property {'layered'|'always_full'} [verificationPolicy]
 */

/**
 * @typedef {object} Task
 * @property {string} id
 * @property {string} projectId
 * @property {string|null} [parentId]
 * @property {'code'|'creative'|'report'} kind
 * @property {string} title
 * @property {'draft'|'ready'|'blocked'|'running'|'waiting_user'|'disconnected'|'pending_review'|'verify_failed'|'merge_conflict'|'failed'|'done'|'cancelled'} status
 * @property {string[]} dependsOn
 * @property {number|null} [difficulty]
 * @property {'planning'|'coding'|'refactor'|'debugging'|'review'|'research'|'ui_design'|'writing'|null} [direction]
 * @property {TaskContract} contract
 * @property {string|null} [assignee]
 * @property {string|null} activeRunId
 * @property {Run[]} runs
 * @property {object|null} [evidence]
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * Worktree assignment uses clientId. A subsequent delivery on that run uses
 * memberId, attemptId and channel. The run ID alone does not identify a retry.
 * Lifecycle entries track a client and attempt independently of the delivery channel.
 * @typedef {object} Dispatch
 * @property {string} projectId
 * @property {string} taskId
 * @property {string} runId
 * @property {string} [clientId]
 * @property {string} [memberId]
 * @property {string} [attemptId]
 * @property {'cli'|'gui'|'api'} [channel]
 * @property {'normal'|'crazy'} [mode]
 * @property {'queued'|'active'|'settled'|'lost'|'aborted'} [status]
 * @property {string} [createdAt]
 * @property {string} [updatedAt]
 */

/**
 * Journal records use ts and type. The remaining fields depend on the producer.
 * @typedef {object} Event
 * @property {string} type
 * @property {string} ts
 * @property {string} [eventId]
 * @property {number} [seq]
 * @property {string|null} [projectId]
 * @property {string|null} [taskId]
 * @property {string|null} [runId]
 * @property {string|null} [attemptId]
 * @property {boolean} [ok]
 * @property {object} [payload]
 */

/**
 * The global chat bucket has projectId=null. A run is always scoped to a task.
 * @typedef {object} WarRoomMessage
 * @property {string} id
 * @property {string|null} projectId
 * @property {string|null} [taskId]
 * @property {string|null} [runId]
 * @property {string|null} [commandId]
 * @property {'user'|'assistant'|'system'} role
 * @property {string} sender
 * @property {string|null} [memberId]
 * @property {'gui'|'cli'|'mcp'|'api'|'unknown'|null} [memberKind]
 * @property {string|null} [channel]
 * @property {'discuss'|'develop'} mode
 * @property {string} text
 * @property {boolean} ok
 * @property {number|null} [latencyMs]
 * @property {string} createdAt
 */

// Error codes omit array indices so they remain stable across records. The
// exact index is available in field. Never include caller data in diagnostics.
export class ContractError extends TypeError {
  constructor(contract, field, reason) {
    const key = (contract + '.' + field).replace(/\[\d+\]/g, '')
      .replace(/([a-z])([A-Z])/g, '$1_$2').replaceAll('.', '_').toUpperCase();
    const code = 'CONTRACT_' + key + '_' + reason;
    super(code + ' (' + contract + '.' + field + ')');
    this.name = 'ContractError';
    this.code = code;
    this.contract = contract;
    this.field = field;
    this.reason = reason;
    this.statusCode = 400;
  }
}

function fail(domain, path, reason) {
  throw new ContractError(domain, path || 'root', reason);
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const rule = (type, accepts, reason = 'TYPE') => ({
  type,
  check(value, domain, path) {
    if (!accepts(value)) fail(domain, path, reason);
  },
});
const optional = field => ({ ...field, optional: true });
const nullable = field => ({
  type: field.type + '|null',
  check(value, domain, path) {
    if (value !== null) field.check(value, domain, path);
  },
});
const choice = (...values) => rule(values.map(v => "'" + v + "'").join('|'), v => values.includes(v), 'ENUM');
const string = rule('string', v => typeof v === 'string');
const text = rule('string', v => typeof v === 'string' && v.trim().length > 0, 'TEXT');
const id = rule('string', v => typeof v === 'string' && v.length > 0 && v.trim() === v &&
  !/[\u0000-\u001f\u007f]/.test(v), 'ID');
const taskId = rule('string', v => typeof v === 'string' && v.trim() === v &&
  !['', '__root__', '__proto__', '.', '..'].includes(v) && !/[/\\\u0000-\u001f\u007f]/.test(v), 'ID');
const bool = rule('boolean', v => typeof v === 'boolean');
// Free-form event payloads and review evidence must survive JSON storage.
// Traverse data properties only, never call getters or toJSON from a message.
function jsonData(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value !== 'object') return Number.isFinite(value);
  if (ancestors.has(value) || (!plain(value) && !Array.isArray(value))) return false;
  ancestors.add(value);
  const keys = Object.keys(value);
  const valid = (!Array.isArray(value) || keys.length === value.length) && keys.every(key => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    return Object.hasOwn(property, 'value') && jsonData(property.value, ancestors);
  });
  ancestors.delete(value);
  return valid;
}
const record = rule('object', value => plain(value) && jsonData(value));
const positiveInt = rule('number', v => Number.isSafeInteger(v) && v > 0, 'RANGE');
const latency = rule('number', v => Number.isFinite(v) && v >= 0, 'RANGE');
const hash = rule('string', v => typeof v === 'string' && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(v), 'FORMAT');
const timestamp = rule('string', v => {
  // Stored timestamps are UTC. Round-trip to reject dates normalized by Date.parse.
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(v)) return false;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString() === v.replace(/(:\d\d)Z$/, '$1.000Z');
}, 'TIMESTAMP');

function list(item) {
  return {
    type: item.type + '[]',
    check(value, domain, path) {
      if (!Array.isArray(value)) fail(domain, path, 'TYPE');
      for (let i = 0; i < value.length; i++) {
        const field = path + '[' + i + ']';
        const entry = Object.getOwnPropertyDescriptor(value, i);
        if (!entry) fail(domain, field, 'REQUIRED');
        if (!Object.hasOwn(entry, 'value')) fail(domain, field, 'TYPE');
        item.check(entry.value, domain, field);
      }
    },
  };
}

const statuses = choice('draft', 'ready', 'blocked', 'running', 'waiting_user', 'disconnected',
  'pending_review', 'verify_failed', 'merge_conflict', 'failed', 'done', 'cancelled');
const direction = choice('planning', 'coding', 'refactor', 'debugging', 'review', 'research', 'ui_design', 'writing');
const strings = list(text);
const reference = optional(nullable(id));

function fields(value, schema, domain, base = '') {
  if (!plain(value)) fail(domain, base, 'TYPE');
  for (const [key, field] of Object.entries(schema)) {
    const path = base ? base + '.' + key : key;
    const prop = Object.getOwnPropertyDescriptor(value, key);
    if (!prop) {
      if (!field.optional) fail(domain, path, 'REQUIRED');
      continue;
    }
    if (!Object.hasOwn(prop, 'value') || !prop.enumerable) fail(domain, path, 'TYPE');
    field.check(prop.value, domain, path);
  }
}

function shape(type, schema, refine) {
  return {
    type, schema,
    check(value, domain = type, path = '') {
      fields(value, schema, domain, path);
      refine?.(value, (key, reason) => fail(domain, path ? path + '.' + key : key, reason));
    },
  };
}

const delivery = shape('Delivery', {
  attemptId: id, channel: id, ok: optional(bool), timedOut: optional(bool), awaitingCommit: optional(bool),
  latencyMs: optional(latency), finishedAt: optional(timestamp), error: optional(nullable(string)),
});
const runMode = choice('normal', 'crazy');
const dispatch = shape('Dispatch', {
  projectId: id, taskId, runId: id, clientId: optional(id), memberId: optional(id),
  attemptId: optional(id), channel: optional(choice('cli', 'gui', 'api')),
  mode: optional(runMode), status: optional(choice('queued', 'active', 'settled', 'lost', 'aborted')),
  createdAt: optional(timestamp), updatedAt: optional(timestamp),
}, (d, reject) => {
  if (!d.clientId && !d.memberId) reject('clientId', 'REQUIRED');
  const lifecycle = d.status || d.mode;
  if (lifecycle) {
    for (const key of ['clientId', 'attemptId', 'mode', 'status', 'createdAt']) {
      if (!d[key]) reject(key, 'REQUIRED');
    }
  }
  if (d.memberId || d.channel || (d.attemptId && !lifecycle)) {
    for (const key of ['memberId', 'attemptId', 'channel']) {
      if (!d[key]) reject(key, 'REQUIRED');
    }
  }
});
const run = shape('Run', {
  id, attempt: positiveInt, clientId: id, sandboxMode: choice('git_worktree', 'creative_sandbox'),
  branch: id, worktreePath: text, baseCommit: hash, checkpoints: strings, startedAt: timestamp,
  taskId: optional(taskId), projectId: optional(id), pid: optional(nullable(positiveInt)),
  logPath: optional(nullable(text)), stoppedAt: optional(nullable(timestamp)), stopReason: optional(nullable(text)),
  delivery: optional(nullable(delivery)), mode: optional(runMode), dispatches: optional(list(dispatch)),
}, (r, reject) => {
  r.dispatches?.forEach((d, i) => {
    const prefix = 'dispatches[' + i + '].';
    if (!d.status) reject(prefix + 'status', 'REQUIRED');
    if (d.runId !== r.id) reject(prefix + 'runId', 'REFERENCE');
    if (d.mode !== (r.mode ?? 'normal')) reject(prefix + 'mode', 'REFERENCE');
    for (const key of ['taskId', 'projectId']) {
      if (r[key] && d[key] !== r[key]) reject(prefix + key, 'REFERENCE');
    }
  });
  if (r.stoppedAt && Date.parse(r.stoppedAt) < Date.parse(r.startedAt)) reject('stoppedAt', 'ORDER');
});
const taskContract = shape('TaskContract', {
  goal: string, nonGoals: strings, allowedPaths: strings, forbiddenPaths: strings, contextFiles: strings,
  verifyCommands: strings, verificationPolicy: optional(choice('layered', 'always_full')),
});
const task = shape('Task', {
  id: taskId, projectId: id, parentId: optional(nullable(taskId)), kind: choice('code', 'creative', 'report'),
  title: text, status: statuses, dependsOn: list(taskId),
  difficulty: optional(nullable(rule('number', v => Number.isFinite(v) && v >= 0.1 && v <= 1, 'RANGE'))),
  direction: optional(nullable(direction)), contract: taskContract, assignee: reference,
  activeRunId: nullable(id), runs: list(run), evidence: optional(nullable(record)),
  createdAt: timestamp, updatedAt: timestamp,
}, (t, reject) => {
  if (t.parentId === t.id) reject('parentId', 'SELF');
  if (Date.parse(t.updatedAt) < Date.parse(t.createdAt)) reject('updatedAt', 'ORDER');
  const deps = new Set();
  t.dependsOn.forEach((dep, i) => {
    if (dep === t.id) reject('dependsOn[' + i + ']', 'SELF');
    if (deps.has(dep)) reject('dependsOn[' + i + ']', 'DUPLICATE');
    deps.add(dep);
  });
  const ids = new Set();
  t.runs.forEach((r, i) => {
    if (ids.has(r.id)) reject('runs[' + i + '].id', 'DUPLICATE');
    if (r.taskId && r.taskId !== t.id) reject('runs[' + i + '].taskId', 'REFERENCE');
    if (r.projectId && r.projectId !== t.projectId) reject('runs[' + i + '].projectId', 'REFERENCE');
    // Embedded runs may omit both owner IDs. run_01 alone cannot bind a dispatch.
    r.dispatches?.forEach((d, j) => {
      const prefix = 'runs[' + i + '].dispatches[' + j + '].';
      if (d.taskId !== t.id) reject(prefix + 'taskId', 'REFERENCE');
      if (d.projectId !== t.projectId) reject(prefix + 'projectId', 'REFERENCE');
    });
    ids.add(r.id);
  });
  if (t.activeRunId !== null && !ids.has(t.activeRunId)) reject('activeRunId', 'REFERENCE');
});

const event = shape('Event', {
  type: rule('string', v => typeof v === 'string' && /^[a-zA-Z][\w.-]*$/.test(v), 'FORMAT'),
  ts: timestamp, eventId: optional(id), seq: optional(positiveInt), projectId: reference,
  taskId: optional(nullable(taskId)), runId: reference, attemptId: reference, ok: optional(bool),
  payload: optional(record),
}, (e, reject) => {
  if (e.type === 'task.created') fields(e, { projectId: id, taskId, status: statuses }, 'Event');
  if (e.type === 'task.transition') fields(e, { taskId, from: statuses, to: statuses }, 'Event');
  if (['task.dispatched', 'task.claimed', 'task.delivery_started'].includes(e.type)) {
    const target = e.type === 'task.delivery_started' ? 'memberId' : 'clientId';
    if (!Object.hasOwn(e, target)) reject(target, 'REQUIRED');
    dispatch.check(e, 'Event');
  }
});
const message = shape('WarRoomMessage', {
  id, projectId: nullable(id), taskId: optional(nullable(taskId)), runId: reference, commandId: reference,
  role: choice('user', 'assistant', 'system'), sender: text, memberId: reference,
  memberKind: optional(nullable(choice('gui', 'cli', 'mcp', 'api', 'unknown'))), channel: reference,
  mode: choice('discuss', 'develop'), text, ok: bool, latencyMs: optional(nullable(latency)), createdAt: timestamp,
}, (m, reject) => {
  if (m.runId && !m.taskId) reject('taskId', 'REFERENCE');
});

// Keep the CI view separate from the executable rules. It cannot change them.
export const contractFields = Object.freeze(Object.fromEntries(
  [run, delivery, taskContract, task, dispatch, event, message].map(({ type, schema }) => [
    type, Object.freeze(Object.fromEntries(Object.entries(schema).map(([key, field]) =>
      [field.optional ? '[' + key + ']' : key, field.type]))),
  ])
));

/** @param {unknown} value @returns {Run} */
export function assertRun(value) {
  run.check(value);
  return /** @type {Run} */ (value);
}

/** @param {unknown} value @returns {Task} */
export function assertTask(value) {
  task.check(value);
  return /** @type {Task} */ (value);
}

/** @param {unknown} value @returns {Dispatch} */
export function assertDispatch(value) {
  dispatch.check(value);
  return /** @type {Dispatch} */ (value);
}

/** @param {unknown} value @returns {Event} */
export function assertEvent(value) {
  event.check(value);
  return /** @type {Event} */ (value);
}

/** @param {unknown} value @returns {WarRoomMessage} */
export function assertWarRoomMessage(value) {
  message.check(value);
  return /** @type {WarRoomMessage} */ (value);
}
