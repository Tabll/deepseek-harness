/**
 * Host end-to-end tests for `session/delete`: permanent deletion of archived,
 * inactive Sessions across JSONL persistence, projection cache, Workspace
 * registry, live Agent teardown, and client removal notifications.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, AgentStartRequest } from '@deepseek-ai/dsh-agent'
import { prepareStoredSession, registerTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import { buildSessionHeader, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import StorageHub from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomainPlugin from '@deepseek-ai/dsh-storage-domain'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createSessionTestRemote, mountTestPersistence, storeSession } from './test-remote.ts'

const sid = (id: string): SessionId => id as SessionId

async function setup() {
  const ctx = new Context()
  const storageRoot = await mkdtemp(join(tmpdir(), 'dsh-delete-storage-'))
  const projectDir = join(storageRoot, 'project')
  await mkdir(projectDir, { recursive: true })
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(storageRoot, { recursive: true, force: true })
  })
  await ctx.plugin(StorageHub)
  await ctx.plugin(StorageJson, { root: join(storageRoot, 'storages') })
  await ctx.plugin(StorageDomainPlugin, { backend: 'json' })
  await mountTestPersistence(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 10, writeIntervalMs: 1000 })
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(WorkspaceRegistry).await()

  ctx.agents.setFactory({
    start: async (ownerCtx: Context, request: AgentStartRequest): Promise<AgentHandle> => {
      if (request.kind === 'data') throw new Error('unexpected createFromData')
      const data = request.kind === 'create'
        ? await ctx.sessionData.create(
          buildSessionHeader(request.sessionId, request.meta),
          { inheritedEventCount: SessionLogOffset(0) },
        )
        : await ctx.sessionData.open(request.sessionId, { mode: 'write' })
      const session = prepareStoredSession(ctx, data, { mode: request.kind === 'create' ? 'create' : 'restore' })
      await data.flush()
      const detachSession = ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      const agent = { id: session.id, session, status: 'idle', ctx: ownerCtx } as Agent
      const detachAgent = await registerTestAgent(ctx, agent)
      return {
        agent,
        dispose: async () => {
          await detachAgent()
          detachSession()
          await data.close()
        },
      }
    },
  })

  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
    cwd: projectDir,
  })
  return { ctx, remote, projectDir }
}

describe('sessions.delete', () => {
  it('refuses deleting an unarchived session and keeps its stored log intact', async () => {
    const { ctx, remote, projectDir } = await setup()
    const id = sid('session-unarchived')
    await storeSession(ctx, buildSessionHeader(id, { cwd: projectDir }))

    const result = await remote.delete({ sessionId: id })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('session/not-archived')
    }
    expect(await ctx.sessionPersistence.stat(id)).toBeDefined()
  })

  it('permanently deletes a cold archived session from disk, cache, and workspace registry', async () => {
    const { ctx, remote, projectDir } = await setup()
    const id = sid('session-cold-archived')
    const workspace = await ctx.workspaceRegistry.create(projectDir)
    const header = buildSessionHeader(id, { cwd: projectDir })
    await storeSession(ctx, header)
    await workspace.attachSession(id)
    await ctx.workspaceRegistry.archiveSession(id)
    const beforeStat = await ctx.sessionPersistence.stat(id)
    expect(beforeStat?.location?.path).toBeDefined()
    expect(existsSync(beforeStat!.location!.path)).toBe(true)

    const removed: SessionId[] = []
    ctx.on('api-session/removed', (sessionId) => { removed.push(sessionId) })

    const result = await remote.delete({ sessionId: id })
    expect(result).toEqual({ ok: true, value: { deleted: true } })
    expect(await ctx.sessionPersistence.stat(id)).toBeUndefined()
    expect(existsSync(beforeStat!.location!.path)).toBe(false)
    expect(ctx.workspaceRegistry.archivedSessionIds).not.toContain(id)
    expect(workspace.sessionIds).not.toContain(id)
    expect(removed).toEqual([id])
  })

  it('disposes a live archived session before removing its persisted directory', async () => {
    const { ctx, remote, projectDir } = await setup()
    const workspace = await ctx.workspaceRegistry.create(projectDir)
    const created = await remote.create({ workspaceId: workspace.id })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const id = created.value.sessionId
    await ctx.workspaceRegistry.archiveSession(id)
    expect(ctx.sessions.get(id)).toBeDefined()
    expect(ctx.agents.get(id)).toBeDefined()

    const result = await remote.delete({ sessionId: id })
    expect(result).toEqual({ ok: true, value: { deleted: true } })
    expect(ctx.sessions.get(id)).toBeUndefined()
    expect(ctx.agents.get(id)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(id)).toBeUndefined()
    expect(ctx.workspaceRegistry.archivedSessionIds).not.toContain(id)
  })

  it('refuses deleting an archived session that still reports active work', async () => {
    const { ctx, remote, projectDir } = await setup()
    const id = sid('session-active-archived')
    await storeSession(ctx, buildSessionHeader(id, { cwd: projectDir }))
    await ctx.workspaceRegistry.archiveSession(id)
    ctx.on('workspace/session-activity', ({ sessionId }, next) =>
      sessionId === id ? Promise.resolve([{ kind: 'turn' }]) : next())

    const result = await remote.delete({ sessionId: id })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('session/agent-busy')
    }
    expect(await ctx.sessionPersistence.stat(id)).toBeDefined()
    expect(ctx.workspaceRegistry.archivedSessionIds).toContain(id)
  })

  it('maps a held persistence write handle to session/writer-held and keeps the session intact', async () => {
    const { ctx, remote, projectDir } = await setup()
    const id = sid('session-writer-held')
    await storeSession(ctx, buildSessionHeader(id, { cwd: projectDir }))
    await ctx.workspaceRegistry.archiveSession(id)
    await using _held = await ctx.sessionPersistence.open(id, 'write')

    const result = await remote.delete({ sessionId: id })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('session/writer-held')
    }
    expect(await ctx.sessionPersistence.stat(id)).toBeDefined()
    expect(ctx.workspaceRegistry.archivedSessionIds).toContain(id)
  })

  it('refuses before disposing a live session when persistence reports delete unsupported', async () => {
    const { ctx, remote, projectDir } = await setup()
    const workspace = await ctx.workspaceRegistry.create(projectDir)
    const created = await remote.create({ workspaceId: workspace.id })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const id = created.value.sessionId
    await ctx.workspaceRegistry.archiveSession(id)

    const originalCapabilities = ctx.sessionPersistence.capabilities.bind(ctx.sessionPersistence)
    ctx.sessionPersistence.capabilities = () => ({ ...originalCapabilities(), delete: false })

    const result = await remote.delete({ sessionId: id })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('gateway/internal')
    }
    expect(ctx.sessions.get(id)).toBeDefined()
    expect(ctx.agents.get(id)).toBeDefined()
    expect(await ctx.sessionPersistence.stat(id)).toBeDefined()
    expect(ctx.workspaceRegistry.archivedSessionIds).toContain(id)
  })

  it('deletes subagent and side-conversation descendants while keeping ordinary forks intact', async () => {
    const { ctx, remote, projectDir } = await setup()
    const rootId = sid('session-root')
    const subagentId = sid('session-subagent')
    const sideId = sid('session-side')
    const forkId = sid('session-fork')
    await storeSession(ctx, buildSessionHeader(rootId, { cwd: projectDir }))
    await storeSession(ctx, buildSessionHeader(subagentId, { cwd: projectDir, origin: 'subagent', parentSession: rootId }))
    await storeSession(ctx, buildSessionHeader(sideId, { cwd: projectDir, origin: 'side', parentSession: rootId }))
    await storeSession(ctx, buildSessionHeader(forkId, { cwd: projectDir, parentSession: rootId }))
    await ctx.workspaceRegistry.archiveSession(rootId)

    const removed: SessionId[] = []
    ctx.on('api-session/removed', (sessionId) => { removed.push(sessionId) })

    const result = await remote.delete({ sessionId: rootId })
    expect(result).toEqual({ ok: true, value: { deleted: true } })
    expect(await ctx.sessionPersistence.stat(rootId)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(subagentId)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(sideId)).toBeUndefined()
    expect(await ctx.sessionPersistence.stat(forkId)).toBeDefined()
    expect(removed[0]).toBe(rootId)
    expect(removed).toHaveLength(3)
    expect(new Set(removed)).toEqual(new Set([rootId, subagentId, sideId]))
  })

  it('refuses deleting a subagent session directly while its creator still exists', async () => {
    const { ctx, remote, projectDir } = await setup()
    const rootId = sid('session-parent')
    const subagentId = sid('session-child-subagent')
    await storeSession(ctx, buildSessionHeader(rootId, { cwd: projectDir }))
    await storeSession(ctx, buildSessionHeader(subagentId, { cwd: projectDir, origin: 'subagent', parentSession: rootId }))
    await ctx.workspaceRegistry.archiveSession(subagentId)

    const result = await remote.delete({ sessionId: subagentId })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('session/agent-busy')
    }
    expect(await ctx.sessionPersistence.stat(subagentId)).toBeDefined()
  })

  it('disposes an owned live Agent on archive stopActivity without emitting api-session/removed', async () => {
    const { ctx, remote, projectDir } = await setup()
    const workspace = await ctx.workspaceRegistry.create(projectDir)
    const created = await remote.create({ workspaceId: workspace.id })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const id = created.value.sessionId
    const removed: SessionId[] = []
    ctx.on('api-session/removed', (sessionId) => { removed.push(sessionId) })

    await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
    expect(ctx.agents.get(id)).toBeUndefined()
    expect(ctx.sessions.get(id)).toBeUndefined()
    expect(removed).toEqual([])
    expect(await ctx.sessionPersistence.stat(id)).toBeDefined()
  })
})
