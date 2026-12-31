import { randomUUID } from "node:crypto";
import { scrubSecrets } from "../core/protocol.mjs";

function reject(message, statusCode = 409) {
  throw Object.assign(new Error(message), { statusCode });
}

// 泳道只保存尚未合并的队列。活动任务占据首位，暂停、等待审核和重启均不释放占位。
export function createDispatchPipeline({
  lanes = new Map(), getProject, getTask, dispatch, onReview, onChange,
}) {
  const locks = new Map();
  const snapshot = lane => structuredClone(lane);
  function project(id) {
    if (!getProject(id)) reject("工程不存在", 404);
  }
  function find(projectId, id) {
    project(projectId);
    const lane = lanes.get(id);
    if (!lane || lane.projectId !== projectId) reject("泳道不存在", 404);
    return lane;
  }
  function active(taskId) {
    return [...lanes.values()].find(lane => lane.activeTaskId === taskId);
  }
  function save(lane, action) {
    onChange?.(snapshot(lane), action);
    return snapshot(lane);
  }
  function validate(lane, ids) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id.trim())) {
      reject("taskIds 必须是任务 ID 数组", 400);
    }
    if (new Set(ids).size !== ids.length) reject("同一任务不可重复入队");
    if (lane.activeTaskId && getTask(lane.activeTaskId) && ids[0] !== lane.activeTaskId) reject("不能移除或移动当前任务");
    const reserved = new Set();
    for (const other of lanes.values()) {
      if (other !== lane) for (const id of other.taskIds) reserved.add(id);
    }
    for (const id of ids) {
      if (reserved.has(id)) reject("任务已在其他泳道中：" + id);
      const task = getTask(id);
      if (!task || task.projectId !== lane.projectId) reject("任务不属于当前工程：" + id, 400);
      if (id === lane.activeTaskId) continue;
      if (!["draft", "ready", "blocked"].includes(task.status)) reject("任务不可入队：" + id);
      if ((task.kind || "code") !== "code") reject("泳道只支持可合并的代码任务", 400);
    }
    return [...ids];
  }
  function create(projectId, { name, memberId, taskIds = [] } = {}) {
    project(projectId);
    const lane = { id: randomUUID(), projectId, name: String(name || "").trim() || "派工泳道",
      memberId: String(memberId || "").trim(), status: "idle", activeTaskId: null, reason: "" };
    lane.taskIds = validate(lane, taskIds);
    lanes.set(lane.id, lane);
    return save(lane, "created");
  }
  function edit(projectId, id, { name, memberId, taskIds } = {}) {
    const lane = find(projectId, id);
    if (taskIds !== undefined) lane.taskIds = validate(lane, taskIds);
    if (lane.activeTaskId && !getTask(lane.activeTaskId)) lane.activeTaskId = null;
    if (name !== undefined) lane.name = String(name).trim() || lane.name;
    if (memberId !== undefined) lane.memberId = String(memberId || "").trim();
    if (lane.status === "completed" && lane.taskIds.length) lane.status = "idle";
    if (lane.status === "waiting" && taskIds !== undefined) return advance(lane);
    return save(lane, "edited");
  }
  function reorder(projectId, id, taskIds) {
    const lane = find(projectId, id);
    if (!Array.isArray(taskIds) || taskIds.length !== lane.taskIds.length ||
        taskIds.some(key => !lane.taskIds.includes(key))) reject("重排必须保留队列中的全部任务", 400);
    return edit(projectId, id, { taskIds });
  }
  function pauseLane(lane, reason) {
    lane.status = "paused";
    lane.reason = scrubSecrets(String(reason)).slice(0, 300);
    return save(lane, "paused");
  }
  function block(taskId, reason) {
    const lane = active(taskId);
    if (!lane) return;
    // 停止/取消已结束本轮执行，保留队列，允许用户移除任务或重新启动。
    if (["ready", "cancelled"].includes(getTask(taskId)?.status)) {
      lane.activeTaskId = null;
      pauseLane(lane, reason);
    } else if (lane.status !== "paused") pauseLane(lane, reason);
  }
  function advance(lane) {
    lane.reason = "";
    const id = lane.taskIds[0];
    if (!id) {
      lane.status = "completed";
      return save(lane, "completed");
    }
    const task = getTask(id);
    if (!task || task.projectId !== lane.projectId) {
      lane.activeTaskId = null;
      return pauseLane(lane, "任务已移除或工程已变化");
    }
    lane.status = "running";
    if (lane.activeTaskId) {
      if (task.status === "pending_review") onReview(task);
      else if (!["running", "waiting_user"].includes(task.status)) return pauseLane(lane, task.status);
      return save(lane, "resumed");
    }
    if (!["draft", "ready", "blocked"].includes(task.status)) return pauseLane(lane, task.status);
    if (task.status === "blocked" || task.dependsOn?.some(dep => getTask(dep)?.status !== "done")) {
      lane.status = "waiting";
      lane.reason = "等待前置任务合并";
      return save(lane, "waiting");
    }
    // dispatch 同步创建 run，异步投递。先占位，以便派工产生的快照与回调都能看到当前棒。
    lane.activeTaskId = id;
    try {
      dispatch(task, lane.memberId || task.assignee);
    } catch (err) {
      if (["draft", "ready", "blocked"].includes(task.status)) lane.activeTaskId = null;
      return pauseLane(lane, err.message);
    }
    return save(lane, "dispatched");
  }
  function start(projectId, id) {
    const lane = find(projectId, id);
    if (lane.status === "running") return snapshot(lane);
    if (!lane.taskIds.length) reject("泳道为空");
    return advance(lane);
  }
  function merged(task) {
    const lane = active(task.id);
    if (lane && lane.projectId === task.projectId) {
      lane.taskIds.shift();
      lane.activeTaskId = null;
      if (lane.status !== "paused" || !lane.taskIds.length) advance(lane);
      else save(lane, "merged");
    }
    for (const other of lanes.values()) {
      if (other.projectId === task.projectId && other.status === "waiting" &&
          getTask(other.taskIds[0])?.dependsOn?.includes(task.id)) advance(other);
    }
  }
  function restore() {
    for (const lane of lanes.values()) {
      if (!["running", "waiting"].includes(lane.status)) continue;
      const task = getTask(lane.activeTaskId);
      if (task?.status === "done" && task.evidence?.mergedCommit) merged(task);
      else advance(lane);
    }
  }
  // T19 的事务锁仍负责最终发布检查。在它之前排队，让同工程的第二条泳道读到最新基线。
  async function withProjectMergeLock(projectId, publish) {
    const previous = locks.get(projectId);
    let release;
    const current = new Promise(resolve => { release = resolve; });
    locks.set(projectId, current);
    try {
      if (previous) await previous;
      return await publish();
    } finally {
      release();
      if (locks.get(projectId) === current) locks.delete(projectId);
    }
  }
  return {
    create, edit, reorder, start, resume: start,
    list(projectId) {
      project(projectId);
      return [...lanes.values()].filter(l => l.projectId === projectId).map(snapshot);
    },
    pause: (projectId, id) => pauseLane(find(projectId, id), "用户暂停"),
    remove(projectId, id) {
      const lane = find(projectId, id);
      if (lane.activeTaskId && getTask(lane.activeTaskId)) reject("当前任务尚未合并");
      lanes.delete(id);
      return save(lane, "removed");
    },
    active, block, merged, restore, withProjectMergeLock,
  };
}
