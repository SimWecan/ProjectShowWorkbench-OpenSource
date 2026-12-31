export function createSecretaryCardRenderer({
  state, api, setStatus, openSettingsModal, refreshSecretaryConfig, refreshMemoryBadge, openMemoryDrawer,
  executeSecretaryUiAction, openFilePreview, upsertChatMessage, refreshProjectData, refreshInteractions,
}) {
  return function renderSecretaryCard(card, msg) {
    const wrap = document.createElement("div");
    wrap.className = "sec-card";

    if (card.cardType === "setup_card") {
      const row = document.createElement("div");
      row.className = "actions-row";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-xs btn-primary";
      btn.textContent = "打开设置 → 智能助手";
      btn.addEventListener("click", () => openSettingsModal("secretary"));
      row.appendChild(btn);
      wrap.appendChild(row);
      return wrap;
    }

    if (card.cardType === "memory_card") {
      const head = document.createElement("div");
      head.className = "sec-card-head";
      const badge = document.createElement("span");
      const isProp = card.subType === "high_sensitivity_proposal";
      badge.className = `sec-badge ${isProp ? "warn" : "ok"}`;
      badge.textContent = isProp ? "高敏感权限边界 · 0 静默自改" : "显式教导 · 已即时写入本地记忆";
      head.appendChild(badge);
      wrap.appendChild(head);

      const actions = document.createElement("div");
      actions.className = "actions-row";
      if (isProp && card.proposal?.id) {
        const okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.className = "btn btn-xs btn-primary";
        okBtn.textContent = "确认采纳";
        okBtn.addEventListener("click", async () => {
          okBtn.disabled = true;
          try {
            await api("POST", `/api/secretary/memory/proposals/${encodeURIComponent(card.proposal.id)}/resolve`, {
              decision: "approve",
            });
            await refreshSecretaryConfig();
            refreshMemoryBadge();
            setStatus("已批准高敏感权限边界提议。");
          } catch (err) {
            okBtn.disabled = false;
            setStatus(`处理提议失败：${err.message}`);
          }
        });
        const noBtn = document.createElement("button");
        noBtn.type = "button";
        noBtn.className = "btn btn-xs";
        noBtn.textContent = "拒绝";
        noBtn.addEventListener("click", async () => {
          noBtn.disabled = true;
          try {
            await api("POST", `/api/secretary/memory/proposals/${encodeURIComponent(card.proposal.id)}/resolve`, {
              decision: "reject",
            });
            refreshMemoryBadge();
            setStatus("已拒绝该提议，保持原安全边界。");
          } catch (err) {
            noBtn.disabled = false;
            setStatus(`拒绝失败：${err.message}`);
          }
        });
        actions.append(okBtn, noBtn);
      } else if (card.mutationId) {
        const undoBtn = document.createElement("button");
        undoBtn.type = "button";
        undoBtn.className = "btn btn-xs";
        undoBtn.textContent = "撤回此记忆";
        undoBtn.addEventListener("click", async () => {
          undoBtn.disabled = true;
          try {
            await api("POST", `/api/secretary/memory/undo/${encodeURIComponent(card.mutationId)}`, {});
            refreshMemoryBadge();
            undoBtn.textContent = "已撤回";
            setStatus("已撤回刚刚写入的智能助手记忆。");
          } catch (err) {
            undoBtn.disabled = false;
            setStatus(`撤回失败：${err.message}`);
          }
        });
        actions.appendChild(undoBtn);
      }

      const openDrawerBtn = document.createElement("button");
      openDrawerBtn.type = "button";
      openDrawerBtn.className = "btn btn-xs";
      openDrawerBtn.textContent = "管理记忆与习惯 →";
      openDrawerBtn.addEventListener("click", () => {
        const targetTab = card.entry?.scope === "global" ? "global" : "project";
        openMemoryDrawer(targetTab);
      });
      actions.appendChild(openDrawerBtn);
      wrap.appendChild(actions);
      return wrap;
    }

    if (card.cardType === "guide_card" && card.plan?.uiActions?.length) {
      const row = document.createElement("div");
      row.className = "actions-row";
      card.plan.uiActions.forEach((act) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn btn-xs btn-primary";
        b.textContent = act.type === "ui.focus_panel"
          ? `定位面板：${act.panel}`
          : (act.type === "ui.prefill_composer" ? "填入指令框" : `切换模式：${act.mode}`);
        b.addEventListener("click", () => executeSecretaryUiAction(act));
        row.appendChild(b);
      });
      wrap.appendChild(row);
      return wrap;
    }

    if (card.cardType === "suggestion_card" && card.plan) {
      const plan = card.plan;
      const head = document.createElement("div");
      head.className = "sec-card-head";
      const badge = document.createElement("span");
      badge.className = "sec-badge warn";
      badge.textContent = "建议档 · 待你确认（未私自派工）";

      const targetWrap = document.createElement("label");
      targetWrap.style.display = "inline-flex";
      targetWrap.style.alignItems = "center";
      targetWrap.style.gap = "5px";
      const targetLbl = document.createElement("span");
      targetLbl.textContent = "派发目标";
      const targetSel = document.createElement("select");
      targetSel.className = "pill-select";
      const usableMembers = state.members.filter((m) => m.kind !== "mcp");
      if (!usableMembers.length && plan.suggestedMember) {
        const opt = document.createElement("option");
        opt.value = plan.suggestedMember;
        opt.textContent = `@${plan.suggestedMember}`;
        targetSel.appendChild(opt);
      } else {
        usableMembers.forEach((m) => {
          const opt = document.createElement("option");
          opt.value = m.name;
          opt.textContent = `@${m.name} (${m.tier || m.kind})`;
          if (plan.suggestedMember && m.name.toLowerCase() === plan.suggestedMember.toLowerCase()) {
            opt.selected = true;
          }
          targetSel.appendChild(opt);
        });
      }
      targetWrap.append(targetLbl, targetSel);
      head.append(badge, targetWrap);
      wrap.appendChild(head);

      if (plan.fileRefs?.length) {
        const filesRow = document.createElement("div");
        filesRow.className = "sec-files";
        const fTitle = document.createElement("span");
        fTitle.textContent = "关联文件：";
        filesRow.appendChild(fTitle);
        plan.fileRefs.forEach((ref) => {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "sec-file-chip";
          chip.textContent = `#${ref}`;
          chip.addEventListener("click", () => openFilePreview(ref));
          filesRow.appendChild(chip);
        });
        wrap.appendChild(filesRow);
      }

      const promptBox = document.createElement("div");
      promptBox.className = "sec-prompt-box";
      promptBox.textContent = plan.refinedPrompt || "";
      wrap.appendChild(promptBox);

      const actions = document.createElement("div");
      actions.className = "actions-row";
      const runConfirm = async (btn, opts = {}) => {
        const chosen = targetSel.value || plan.suggestedMember || "";
        btn.disabled = true;
        try {
          setStatus(`智能助手正在向 @${chosen} 派发并执行实证核验…`);
          const res = await api("POST", `/api/secretary/turn/${encodeURIComponent(card.turnId)}/confirm`, {
            targetMember: chosen,
            ...opts,
          });
          if (res.replyMessage) upsertChatMessage(res.replyMessage);
          await Promise.all([refreshProjectData(), refreshInteractions()]);
          setStatus(`智能助手已完成 @${chosen} 结果汇总：${res.digest?.verdictLabel || "已回传"}`);
        } catch (err) {
          btn.disabled = false;
          setStatus(`确认派发失败：${err.message}`);
        }
      };

      const btnRead = document.createElement("button");
      btnRead.type = "button";
      btnRead.className = "btn btn-xs btn-primary";
      btnRead.textContent = "确认派发 (只读快答)";
      btnRead.addEventListener("click", () => runConfirm(btnRead));

      const btnWrite = document.createElement("button");
      btnWrite.type = "button";
      btnWrite.className = "btn btn-xs";
      btnWrite.textContent = "隔离 Worktree 派发 (写入核验)";
      btnWrite.addEventListener("click", () => runConfirm(btnWrite, { modeOverride: "write" }));

      const btnEdit = document.createElement("button");
      btnEdit.type = "button";
      btnEdit.className = "btn btn-xs";
      btnEdit.textContent = "填入输入框微调";
      btnEdit.addEventListener("click", () => {
        const chosen = targetSel.value || plan.suggestedMember || "";
        const outcome = chosen && plan.suggestedMember && chosen.toLowerCase() !== plan.suggestedMember.toLowerCase()
          ? "overridden"
          : "edited";
        api("POST", "/api/secretary/feedback", {
          turnId: card.turnId,
          projectId: state.currentProjectId || null,
          outcome,
          intent: plan.intent || "general",
          suggestedMember: plan.suggestedMember || "",
          finalMember: chosen,
        }).catch(() => {});
        executeSecretaryUiAction({
          type: "ui.prefill_composer",
          text: `${chosen ? `@${chosen} ` : ""}${plan.refinedPrompt || ""}`,
        });
      });

      actions.append(btnRead, btnWrite, btnEdit);
      wrap.appendChild(actions);
      return wrap;
    }

    if (card.cardType === "plan_card" && card.plan) {
      const plan = card.plan;
      const head = document.createElement("div");
      head.className = "sec-card-head";
      const badge = document.createElement("span");
      badge.className = "sec-badge warn";
      badge.textContent = `放权计划待批准 · 共 ${plan.steps?.length || 0} 步`;
      head.appendChild(badge);
      wrap.appendChild(head);

      const list = document.createElement("div");
      list.className = "sec-prompt-box";
      list.textContent = (plan.steps || [])
        .map((s, idx) => `${idx + 1}. [${s.mode === "write" ? "隔离写入" : "只读分析"}] @${s.member}：${s.promptTemplate}`)
        .join("\n");
      wrap.appendChild(list);

      const actions = document.createElement("div");
      actions.className = "actions-row";
      const approveAll = document.createElement("button");
      approveAll.type = "button";
      approveAll.className = "btn btn-xs btn-primary";
      approveAll.textContent = "批准执行全部步骤";
      approveAll.addEventListener("click", async () => {
        approveAll.disabled = true;
        try {
          setStatus("智能助手正在按计划执行全部步骤…");
          const res = await api("POST", `/api/secretary/turn/${encodeURIComponent(card.turnId)}/confirm`, {});
          if (res.replyMessage) upsertChatMessage(res.replyMessage);
          await Promise.all([refreshProjectData(), refreshInteractions()]);
          setStatus(`计划执行完成：${res.digest?.verdictLabel || "已汇总"}`);
        } catch (err) {
          approveAll.disabled = false;
          setStatus(`执行计划失败：${err.message}`);
        }
      });

      const hasReadStep = (plan.steps || []).some((s) => s.mode === "read");
      if (hasReadStep) {
        const readOnlyBtn = document.createElement("button");
        readOnlyBtn.type = "button";
        readOnlyBtn.className = "btn btn-xs";
        readOnlyBtn.textContent = "仅跑只读步骤";
        readOnlyBtn.addEventListener("click", async () => {
          readOnlyBtn.disabled = true;
          try {
            const res = await api("POST", `/api/secretary/turn/${encodeURIComponent(card.turnId)}/confirm`, { onlyReadSteps: true });
            if (res.replyMessage) upsertChatMessage(res.replyMessage);
            setStatus("已完成只读步骤执行。");
          } catch (err) {
            readOnlyBtn.disabled = false;
            setStatus(`只读执行失败：${err.message}`);
          }
        });
        actions.appendChild(readOnlyBtn);
      }

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn btn-xs";
      cancelBtn.textContent = "取消计划";
      cancelBtn.addEventListener("click", async () => {
        try {
          await api("POST", `/api/secretary/turn/${encodeURIComponent(card.turnId)}/cancel`, {});
          setStatus("已取消该智能助手执行计划。");
        } catch (err) {
          setStatus(`取消失败：${err.message}`);
        }
      });

      actions.prepend(approveAll);
      actions.appendChild(cancelBtn);
      wrap.appendChild(actions);
      return wrap;
    }

    if (card.cardType === "digest_card" && card.digest) {
      const dg = card.digest;
      const head = document.createElement("div");
      head.className = "sec-card-head";
      const badge = document.createElement("span");
      const cls = dg.verdict === "verified_complete"
        ? "ok"
        : (dg.verdict === "unsubstantiated_claim" ? "err" : "warn");
      badge.className = `sec-badge ${cls}`;
      badge.textContent = `真实性判定：${dg.verdictLabel || dg.verdict}`;
      head.appendChild(badge);
      wrap.appendChild(head);

      if (dg.changes?.length) {
        const filesRow = document.createElement("div");
        filesRow.className = "sec-files";
        const lbl = document.createElement("span");
        lbl.textContent = `Git 实证变更 (${dg.changes.length})：`;
        filesRow.appendChild(lbl);
        dg.changes.slice(0, 12).forEach((ch) => {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "sec-file-chip";
          chip.textContent = ch.path;
          chip.addEventListener("click", () => openFilePreview(ch.path));
          filesRow.appendChild(chip);
        });
        wrap.appendChild(filesRow);
      }

      const targetTaskId = msg.taskId || state.selectedTaskId;
      if (dg.canMarkTaskDone && targetTaskId) {
        const actions = document.createElement("div");
        actions.className = "actions-row";
        const markBtn = document.createElement("button");
        markBtn.type = "button";
        markBtn.className = "btn btn-xs btn-primary";
        markBtn.textContent = "✅ 实证通过 · 同步任务节点为已完成";
        markBtn.addEventListener("click", async () => {
          try {
            await api("POST", `/api/tasks/${encodeURIComponent(targetTaskId)}/approve`, {
              summary: dg.summary || "",
            });
            await refreshProjectData();
            setStatus("已根据 Git 真实变更证据将当前任务标为 ✅ 已完成。");
          } catch (err) {
            setStatus(`同步任务完成失败：${err.message}`);
          }
        });
        actions.appendChild(markBtn);
        wrap.appendChild(actions);
      } else if (dg.verdict === "unsubstantiated_claim") {
        const guardNote = document.createElement("div");
        guardNote.style.fontSize = "11px";
        guardNote.style.color = "var(--status-error)";
        guardNote.textContent = "🛡 任务树真实性守门已激活：未检测到真实 Git 代码改动，已禁止直接勾选完成。";
        wrap.appendChild(guardNote);
      }

      if (dg.steps?.length) {
        const details = document.createElement("details");
        details.className = "sec-raw-details";
        const sum = document.createElement("summary");
        sum.textContent = `查看下游 AI 原始回复明细（${dg.steps.length} 步）`;
        const pre = document.createElement("pre");
        pre.className = "sec-raw-pre";
        pre.textContent = dg.steps
          .map((s) => `【@${s.member} · ${s.mode === "write" ? "隔离写入" : "只读"}】\n${s.cleanedReply || s.error || "（无输出）"}`)
          .join("\n\n");
        details.append(sum, pre);
        wrap.appendChild(details);
      }
      return wrap;
    }

    return wrap;
  };
}
