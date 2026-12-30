import { TERMINAL_HANDLE_RE, makeCodedError } from './protocol.mjs'

function classifyHostError(err, capabilityHint = null) {
  const code = String(err?.code || 'action_failed')
  if (code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted') {
    return makeCodedError('permission_denied', err?.message || `宿主拒绝访问（缺少 ${capabilityHint || '所需权限'}）`, {
      missingCapability: capabilityHint,
      hostCode: code,
      explicitRejection: true,
      retryable: false
    })
  }
  if (code === 'unavailable' || code === 'runtime_unavailable' || code === 'runtime_unreachable') {
    return makeCodedError('service_offline', err?.message || 'Orca 宿主运行时当前不可达', {
      hostCode: code,
      explicitRejection: true,
      retryable: true
    })
  }
  if (code === 'timeout' || code === 'cancelled') {
    return makeCodedError('ambiguous_timeout', err?.message || '调用 Orca 宿主超时，结果未确认', {
      hostCode: code,
      ambiguous: true,
      retryable: false
    })
  }
  return makeCodedError(code, err?.message || 'Orca 宿主操作失败', {
    hostCode: code,
    explicitRejection: true,
    retryable: Boolean(err?.retryable)
  })
}

function assertLocalWorkspaceId(workspaceId) {
  if (
    typeof workspaceId !== 'string' ||
    !workspaceId.trim() ||
    workspaceId.length > 4096 ||
    /[\u0000-\u001F\u007F]/.test(workspaceId)
  ) {
    throw makeCodedError('invalid_params', '工作区 ID 非法', { explicitRejection: true })
  }
  return workspaceId
}

export function isFolderWorkspaceKind(kind) {
  return kind === 'folder' || kind === 'folder-workspace'
}

/**
 * Minimal fail-closed Orca Host API 1.10 adapter (0.3.6):
 * - Strictly uses ONLY native Host API 1.10 methods backed by 3 host capabilities:
 *   `workspace:read`, `workspace:write`, `agent:read` (plus `storage:own` in journal).
 * - ZERO `agent:launch`, ZERO `terminal:read`, ZERO CLI execution or fallback!
 * - Structurally impossible to launch an ordinary/public terminal session or bypass host permissions.
 */
export function createOrcaAdapter({
  host = null,
  grantedCapabilities = null
} = {}) {
  const hasHost = Boolean(host && typeof host.call === 'function')

  function hasCapability(cap) {
    if (!hasHost) return false
    if (!Array.isArray(grantedCapabilities)) return false
    return grantedCapabilities.includes(cap)
  }

  function assertHostCapability(cap) {
    if (!hasHost) {
      throw makeCodedError('service_offline', '未连接到 Orca Host API 运行时，已拒绝绕过调用。', {
        missingCapability: cap,
        explicitRejection: true,
        retryable: false
      })
    }
    if (!hasCapability(cap)) {
      throw makeCodedError(
        'permission_denied',
        `宿主未授予 ${cap} 权限，已禁止执行（零 CLI 绕过路径）。`,
        {
          missingCapability: cap,
          explicitRejection: true,
          retryable: false
        }
      )
    }
  }

  return {
    getCapabilitiesSummary() {
      return {
        hasHostApi: hasHost,
        allowCliBridge: false,
        cliBridgeRemoved: true,
        failClosedCapabilities: true,
        hostMethods: {
          workspaceList: hasHost && host.has('workspace.list') && hasCapability('workspace:read'),
          workspaceOpen: hasHost && host.has('workspace.open') && hasCapability('workspace:write'),
          terminalList: hasHost && host.has('terminal.list') && hasCapability('workspace:read'),
          terminalFocus: hasHost && host.has('terminal.focus') && hasCapability('workspace:write'),
          agentsList: hasHost && host.has('agents.list') && hasCapability('agent:read')
        }
      }
    },

    async listWorkspaces({ signal } = {}) {
      assertHostCapability('workspace:read')
      if (!host.has('workspace.list')) {
        throw makeCodedError('service_offline', '宿主未暴露 workspace.list 接口')
      }
      try {
        const res = await host.call('workspace.list', undefined, { signal })
        const workspaces = Array.isArray(res?.workspaces) ? res.workspaces : []
        return {
          source: 'host_api',
          truncated: Boolean(res?.truncated),
          workspaces: workspaces
            .filter((w) => w && typeof w.id === 'string' && (w.hostId === 'local' || w.hostId === null))
            .map((w) => ({
              id: w.id,
              name: w.name || '',
              project: w.project || null,
              kind: isFolderWorkspaceKind(w.kind) ? 'folder' : 'worktree',
              hostId: w.hostId ?? 'local'
            }))
        }
      } catch (err) {
        throw classifyHostError(err, 'workspace:read')
      }
    },

    async listTerminals(workspaceId, { signal } = {}) {
      assertLocalWorkspaceId(workspaceId)
      assertHostCapability('workspace:read')
      if (!host.has('terminal.list')) {
        throw makeCodedError('service_offline', '宿主未暴露 terminal.list 接口')
      }
      try {
        const res = await host.call('terminal.list', { workspaceId }, { signal })
        return {
          source: 'host_api',
          terminals: Array.isArray(res?.terminals) ? res.terminals : [],
          truncated: Boolean(res?.truncated)
        }
      } catch (err) {
        throw classifyHostError(err, 'workspace:read')
      }
    },

    async listAgents(workspaceId, { signal } = {}) {
      assertLocalWorkspaceId(workspaceId)
      assertHostCapability('agent:read')
      if (!host.has('agents.list')) {
        throw makeCodedError('service_offline', '宿主未暴露 agents.list 接口')
      }
      try {
        const res = await host.call('agents.list', { workspaceId }, { signal })
        return {
          source: 'host_api',
          agents: Array.isArray(res?.agents)
            ? res.agents.map((a) => ({
                ...a,
                sessionIdNamespace: 'agent_native'
              }))
            : []
        }
      } catch (err) {
        throw classifyHostError(err, 'agent:read')
      }
    },

    async focusTerminal(terminalId, { signal } = {}) {
      if (typeof terminalId !== 'string' || !TERMINAL_HANDLE_RE.test(terminalId.trim())) {
        throw makeCodedError('invalid_params', '终端 ID 格式非法', { explicitRejection: true })
      }
      assertHostCapability('workspace:write')
      if (!host.has('terminal.focus')) {
        throw makeCodedError('service_offline', '宿主未暴露 terminal.focus 接口')
      }
      try {
        const res = await host.call('terminal.focus', { terminalId: terminalId.trim() }, { signal })
        return { source: 'host_api', focused: Boolean(res?.focused) }
      } catch (err) {
        throw classifyHostError(err, 'workspace:write')
      }
    },

    async openWorkspace(workspaceId, { signal } = {}) {
      assertLocalWorkspaceId(workspaceId)
      assertHostCapability('workspace:write')
      if (!host.has('workspace.open')) {
        throw makeCodedError('service_offline', '宿主未暴露 workspace.open 接口')
      }
      try {
        const res = await host.call('workspace.open', { workspaceId }, { signal })
        return { source: 'host_api', opened: Boolean(res?.opened) }
      } catch (err) {
        throw classifyHostError(err, 'workspace:write')
      }
    }
  }
}
