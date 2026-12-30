import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../../worker.mjs'
import { createWorkerRuntime } from '../../worker.mjs'
import { createStorageJournal } from '../../lib/storage-journal.mjs'

function assertStrictJsonValue(value: unknown, pathLabel = '$') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    assert.equal(Number.isFinite(value), true, `Non-finite number at ${pathLabel}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertStrictJsonValue(item, `${pathLabel}[${i}]`))
    return
  }
  assert.equal(typeof value, 'object', `Non-JSON primitive (${typeof value}) at ${pathLabel}`)
  const proto = Object.getPrototypeOf(value)
  assert.equal(proto === Object.prototype || proto === null, true, `Non-plain object at ${pathLabel}`)
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assert.notEqual(v, undefined, `Undefined property value rejected by real Orca JsonValue IPC at ${pathLabel}.${k}`)
    assertStrictJsonValue(v, `${pathLabel}.${k}`)
  }
}

test('0.3.6 enforces 4 minimal capabilities (agent:launch & terminal:read & settings:own removed), closed RPC whitelist, strict JsonValue IPC, and glance/closeout validation', async () => {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    for (const bad of [
      { url: 'https://example.invalid' },
      { method: 'POST' },
      { command: 'echo hi' },
      { path: '/etc/passwd' },
      'raw-string'
    ]) {
      assert.deepEqual(await worker.request('board.read', bad), { error: 'denied' })
    }

    // Legacy ordinary-terminal dispatch handlers MUST NOT be exposed in 0.3.6
    const caps = await worker.request('health.capabilities', null)
    assertStrictJsonValue(caps, 'health.capabilities')
    assert.equal(caps.ok, true)
    assert.equal(caps.version, '0.3.11')
    assert.equal(caps.architecture, 'single_source_of_truth_bridge')
    assert.equal(caps.minimalCapabilitiesCount, 4)
    assert.equal(caps.settingsPermissionRemoved, true)
    assert.equal(caps.agentLaunchRemoved, true)
    assert.equal(caps.orca.hasHostApi, true)
    assert.equal(caps.orca.allowCliBridge, false)
    assert.equal(caps.orca.cliBridgeRemoved, true)
    assert.equal(caps.orca.failClosedCapabilities, true)
    assert.equal(caps.orca.hostMethods.workspaceList, true)
    assert.equal(caps.orca.hostMethods.workspaceOpen, true)
    assert.equal(caps.orca.hostMethods.terminalFocus, true)
    assert.equal(caps.orca.hostMethods.agentsList, true)
    assert.equal(caps.orca.hostMethods.agentLaunch, undefined)
    assert.equal(caps.orca.hostMethods.terminalRead, undefined)
    assert.equal(caps.persistence.serializedWrites, true)
    assert.equal(caps.persistence.neverPersistsDraftBody, true)
    assert.equal(caps.reservedExtensions.closeoutBackfill.item, 106)
    assert.equal(caps.reservedExtensions.macHomeDispatch.targetBotName, 'mac 助手')
    assert.equal(caps.reservedExtensions.macHomeDispatch.forbidsSilentFallback, true)

    // macHome.send rejects unconfirmed calls and returns strict JsonValue
    const unconfirmed = await worker.request('macHome.send', {
      confirmToken: 'mhcfm_12345678',
      confirmed: false,
      idempotencyKey: 'mhidem_123456'
    })
    assertStrictJsonValue(unconfirmed, 'macHome.send(unconfirmed)')
    assert.equal(unconfirmed.ok, false)
    assert.equal(unconfirmed.delivered, false)
    assert.equal(unconfirmed.code, 'CONFIRMATION_REQUIRED')

    // task.glance.save strictly validates over-length and markdown links and returns strict JsonValue
    const overLen = await worker.request('task.glance.save', {
      taskKey: 't12345678',
      snapshotRev: 'rev_1',
      field: 'setWaitingFor',
      value: '等'.repeat(201)
    })
    assertStrictJsonValue(overLen, 'task.glance.save(overLen)')
    assert.equal(overLen.ok, false)
    assert.equal(overLen.code, 'GLANCE_TOO_LONG')

    const badLink = await worker.request('task.glance.save', {
      taskKey: 't12345678',
      snapshotRev: 'rev_1',
      field: 'setNextAfterCondition',
      value: '查看 [[内部笔记]] 链接'
    })
    assertStrictJsonValue(badLink, 'task.glance.save(badLink)')
    assert.equal(badLink.ok, false)
    assert.equal(badLink.code, 'GLANCE_MARKDOWN_LINK')

    // R3 EMPTY_PATCH and Item 106 closeoutBackfill strict checks preserved
    const emptyKeep = await worker.request('task.update.preview', {
      taskKey: 't12345678',
      snapshotRev: 'rev_1',
      patch: { setActionState: 'keep' }
    })
    assertStrictJsonValue(emptyKeep, 'task.update.preview(empty)')
    assert.equal(emptyKeep.ok, false)
    assert.equal(emptyKeep.code, 'EMPTY_PATCH')

    const badDate = await worker.request('task.update.preview', {
      taskKey: 't12345678',
      snapshotRev: 'rev_1',
      patch: { setDone: true, closeoutBackfill: { mode: 'close', actualDoneDate: '2026-02-30' } }
    })
    assertStrictJsonValue(badDate, 'task.update.preview(badDate)')
    assert.equal(badDate.ok, false)
    assert.equal(badDate.code, 'INVALID_ACTUAL_DONE_DATE')

    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(worker.posts, [])
  } finally {
    await worker.deactivate()
  }
})

test('Fail-closed when grantedCapabilities is missing or omits workspace:write (zero CLI bypass)', async () => {
  const runtime = createWorkerRuntime({
    orca: {
      host: {
        has: () => true,
        call: async () => {
          throw hostError('capability_denied', 'workspace:write not granted')
        }
      },
      grantedCapabilities: null as unknown as string[]
    }
  })
  const caps = await runtime.handlers['health.capabilities'](null)
  assert.equal(caps.orca.hostMethods.workspaceList, false)
  assert.equal(caps.orca.hostMethods.workspaceOpen, false)
  assert.equal(caps.orca.hostMethods.terminalFocus, false)
  assert.equal(caps.orca.cliBridgeRemoved, true)
})

test('10-way concurrent storage journal writes retain all entries and NEVER persist draft/prompt body', async () => {
  const backing: Record<string, unknown> = {}
  const delayedStorage = {
    async get(key: string) {
      await new Promise((r) => setTimeout(r, 4))
      return backing[key] ? structuredClone(backing[key]) : null
    },
    async set(key: string, value: unknown) {
      await new Promise((r) => setTimeout(r, 4))
      backing[key] = structuredClone(value)
    }
  }
  const journal = createStorageJournal({ orcaStorage: delayedStorage })
  await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      journal.recordDispatch({
        kind: 'mac_home',
        idempotencyKey: `mhidem_conc_${idx}`,
        sourceKey: `src_task_${idx}`,
        taskTitle: `并发任务 ${idx}`,
        correlationId: `bd_0000000${idx}`,
        confirmedPromptText: `敏感正文绝不落盘_${idx}`,
        state: idx % 2 === 0 ? 'started_and_verified' : 'unknown_receipt'
      })
    )
  )
  const list = await journal.listDispatches(20)
  assert.equal(list.length, 10, 'All 10 concurrent cross-task dispatches must be retained')
  for (const d of list) {
    assert.equal(d.confirmedPromptText, null, '0.3.6 storage:own must NEVER persist draft body')
  }
  assert.equal(JSON.stringify(backing).includes('敏感正文绝不落盘'), false)
})

test('Orca plugin worker fails closed cleanly when storage:own is denied', async () => {
  const host = mockHost({
    capabilities: ['workspace:read'],
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const rb = await worker.request('task.update.undo', { opId: 'op_any_1234' })
    assertStrictJsonValue(rb, 'task.update.undo(denied)')
    assert.equal(rb.ok, false)
    assert.equal(rb.code, 'permission_denied')
    assert.equal(rb.missingCapability, 'storage:own')
  } finally {
    await worker.deactivate()
  }
})
