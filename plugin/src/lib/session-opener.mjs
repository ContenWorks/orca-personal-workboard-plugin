import { SAFE_ID_RE, assertAllowedKeys, assertBoundedString } from './protocol.mjs'
import { postLoopbackBoardAction } from './board-bridge.mjs'

/**
 * Feature 1: Open the exact, live-verified existing Orca session associated with a task card.
 * - `terminal`: native Host API 1.10 (`workspace.list` -> `terminal.list` -> `agents.list` -> `terminal.focus`).
 * - `bot_chat`: pinned single-source-of-truth loopback backend (`POST /api/open/chat` -> `orca bot chats open --focus`).
 * - `worktree_chat` / `workspace`: native Host API 1.10 (`workspace.list` -> `workspace.open`) or pinned `/api/open/execution`.
 * - ZERO silent fallback to unrelated/public sessions or Home Chat!
 */
export async function openAssociatedSession({
  input,
  snapshotState,
  orcaAdapter,
  bridgeOptions = {},
  postBoardActionFn = postLoopbackBoardAction,
  signal
}) {
  assertAllowedKeys(input, ['taskKey', 'sessionHandle', 'snapshotRev'], 'session.open')
  const taskKey = assertBoundedString(input.taskKey, { name: 'taskKey', min: 8, max: 64, pattern: SAFE_ID_RE })
  const sessionHandle = assertBoundedString(input.sessionHandle, { name: 'sessionHandle', min: 8, max: 64, pattern: SAFE_ID_RE })
  const snapshotRev = assertBoundedString(input.snapshotRev, { name: 'snapshotRev', min: 4, max: 64, pattern: SAFE_ID_RE })

  if (!snapshotState || snapshotState.snapshotRev !== snapshotRev) {
    return {
      ok: false,
      code: 'stale_snapshot',
      error: '看板快照已过期，请先刷新看板再打开关联会话。'
    }
  }

  const task = snapshotState.tasksByKey.get(taskKey)
  const target = snapshotState.sessionsByHandle.get(sessionHandle)
  if (
    !task ||
    !target ||
    target.taskKey !== taskKey ||
    !task.allowedSessionHandles ||
    !task.allowedSessionHandles.has(sessionHandle)
  ) {
    return {
      ok: false,
      code: 'session_not_found',
      error: '未找到该任务对应的已验证关联会话句柄（可能已失效或未经精确关联）。'
    }
  }

  try {
    // Case A: Live terminal-backed session (native Host API)
    if (target.sessionKind === 'terminal') {
      const { workspaces, truncated: wsTruncated } = await orcaAdapter.listWorkspaces({ signal })
      const exactWs = workspaces.find((w) => w.id === target.worktreeId)
      if (!exactWs) {
        return {
          ok: false,
          code: wsTruncated ? 'list_truncated_unverifiable' : 'session_stale',
          error: wsTruncated
            ? '本机工作区列表已截断，无法确证原工作区归属，已阻断盲目打开。'
            : '原关联工作区已不存在或不在本机，已阻止打开以避免同名误匹配。'
        }
      }

      const { terminals, truncated: termTruncated } = await orcaAdapter.listTerminals(exactWs.id, { signal })
      const exactTerm = terminals.find((t) => t.id === target.terminalId)
      if (!exactTerm) {
        return {
          ok: false,
          code: termTruncated ? 'list_truncated_unverifiable' : 'session_stale',
          error: termTruncated
            ? '工作区终端列表已截断（超出 50 项上限），无法确证目标终端状态，已阻断打开。'
            : '原关联终端会话已关闭或失效，未切换至其他同名会话。'
        }
      }

      if (target.expectedNativeSessionId || target.expectedAgent || target.requireLiveAgent) {
        const { agents } = await orcaAdapter.listAgents(exactWs.id, { signal })
        const onTerm = agents.find((a) => a.terminalId === target.terminalId)

        if (target.expectedNativeSessionId) {
          if (!onTerm || (onTerm.sessionIdNamespace === 'agent_native' && !onTerm.sessionId)) {
            return {
              ok: false,
              code: 'session_stale',
              error: '原终端已无匹配智能体会话（可能已退出或复用为普通终端），已阻断打开。'
            }
          }
          if (
            onTerm.sessionIdNamespace === 'agent_native' &&
            onTerm.sessionId !== target.expectedNativeSessionId
          ) {
            return {
              ok: false,
              code: 'session_mismatch',
              error: '目标终端已切换为其他会话 ID，已阻断打开以防误入其他会话。'
            }
          }
        }

        if (target.expectedAgent && onTerm && onTerm.agent && onTerm.agent !== target.expectedAgent) {
          return {
            ok: false,
            code: 'session_mismatch',
            error: `目标终端当前运行的智能体（${onTerm.agent}）与原记录（${target.expectedAgent}）不一致，已阻断打开。`
          }
        }

        if (target.requireLiveAgent && !onTerm) {
          return {
            ok: false,
            code: 'session_stale',
            error: '原终端中的智能体已退出或终端已被复用为普通 Shell，已阻断打开。'
          }
        }
      }

      const focus = await orcaAdapter.focusTerminal(target.terminalId, { signal })
      if (!focus.focused) {
        return {
          ok: false,
          code: 'focus_not_confirmed',
          locateScope: 'terminal_pane',
          verifiedLive: true,
          error: '已核实终端存活，但宿主未确认窗口焦点切入目标窗格（可能被新聚焦覆盖或无可见桌面窗口）。'
        }
      }

      return {
        ok: true,
        opened: true,
        verifiedLive: true,
        locateScope: 'terminal_pane',
        transport: focus.source,
        message: `已精准定位并聚焦关联终端会话「${target.title || exactTerm.title || '目标会话'}」`
      }
    }

    // Case B: Bot chat session -> pinned single-source-of-truth loopback backend (`/api/open/chat`)
    if (target.sessionKind === 'bot_chat') {
      const res = await postBoardActionFn(bridgeOptions, {
        pathname: '/api/open/chat',
        payload: { node: 'mac', chatId: target.chatId },
        signal
      })
      const body = res?.json || {}
      if (!body.ok || res.statusCode < 200 || res.statusCode >= 300) {
        return {
          ok: false,
          code: res.statusCode === 404 ? 'session_stale' : body.code || 'action_failed',
          error: body.error || `打开关联 Bot 会话失败（HTTP ${res.statusCode}），未切换至其他会话。`
        }
      }
      return {
        ok: true,
        opened: true,
        verifiedLive: true,
        locateScope: 'bot_chat_tab',
        transport: 'pinned_loopback_board',
        message: body.message || `已验证并聚焦关联 Bot 会话「${target.title || '目标会话'}」`
      }
    }

    // Case C: Structured chat session (`worktree_chat`) or verified execution workspace (`workspace`)
    if (target.sessionKind === 'worktree_chat' || target.sessionKind === 'workspace') {
      if (target.worktreeId) {
        const { workspaces, truncated: wsTruncated } = await orcaAdapter.listWorkspaces({ signal })
        const exactWs = workspaces.find((w) => w.id === target.worktreeId)
        if (!exactWs) {
          return {
            ok: false,
            code: wsTruncated ? 'list_truncated_unverifiable' : 'session_stale',
            error: wsTruncated
              ? '本机工作区列表已截断，无法确证执行工作区归属。'
              : '原关联执行所在工作区已不存在或不在本机，未回退到公共或 Bot Home 会话。'
          }
        }
        const wsOpen = await orcaAdapter.openWorkspace(exactWs.id, { signal })
        if (!wsOpen.opened) {
          return {
            ok: false,
            code: 'focus_not_confirmed',
            locateScope: 'workspace_only',
            verifiedLive: true,
            error: '已核实关联工作区存在，但宿主未确认打开该工作区。'
          }
        }
        return {
          ok: true,
          opened: true,
          verifiedLive: true,
          locateScope: 'workspace_only',
          transport: wsOpen.source,
          message:
            target.sessionKind === 'worktree_chat'
              ? `已定位关联结构化会话所在工作区「${exactWs.name || target.title || '目标工作区'}」（Orca 1.4.326 Host API 暂不支持直达单个非 Bot 聊天标签）`
              : `已核实并打开关联执行工作区「${exactWs.name || target.title || '目标工作区'}」`
        }
      }

      // Fallback ONLY to exact whitelisted task execution via pinned loopback board (never to Home Chat!)
      const res = await postBoardActionFn(bridgeOptions, {
        pathname: '/api/open/execution',
        payload: { taskId: task.id, locateMode: 'auto' },
        signal
      })
      const body = res?.json || {}
      if (!body.ok || res.statusCode < 200 || res.statusCode >= 300) {
        return {
          ok: false,
          code: res.statusCode === 404 ? 'session_stale' : body.code || 'action_failed',
          error: body.error || `定位关联执行会话失败（HTTP ${res.statusCode}）`
        }
      }
      return {
        ok: true,
        opened: true,
        verifiedLive: true,
        locateScope: body.locateScope === 'bot_chat' ? 'bot_chat_tab' : 'workspace_only',
        transport: 'pinned_loopback_board',
        message: body.message || '已定位关联执行会话'
      }
    }

    return { ok: false, code: 'unsupported_session_kind', error: '不支持的关联会话类型' }
  } catch (err) {
    const code = err?.code || 'action_failed'
    return {
      ok: false,
      code:
        code === 'permission_denied' || code === 'service_offline' || code === 'identity' || code === 'offline'
          ? code
          : 'action_failed',
      missingCapability: err?.missingCapability || null,
      error: err?.message || '打开关联会话失败'
    }
  }
}
