import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolDefinition, ToolExecution, ToolGuard, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, name } from '../src/index.ts'
import { REQUEST_WAIT_EXTENSION_TOOL } from '../src/extension-tool.ts'
import { DEFAULT_SETTINGS, type LimitTimeoutSettings } from '../src/shared.ts'

type Ref<T> = { get(): T }

function config(overrides: Partial<LimitTimeoutSettings> = {}) {
  const value = { ...DEFAULT_SETTINGS, ...overrides }
  const ref = <T>(current: T): Ref<T> => ({ get: () => current })
  return {
    defaultLimitMs: ref(value.defaultLimitMs),
    hardLimitMs: ref(value.hardLimitMs),
    allowEscalation: ref(value.allowEscalation),
    requireExplicitJobWaitMs: ref(value.requireExplicitJobWaitMs),
    suppressRepeatToolReminders: ref(value.suppressRepeatToolReminders),
  }
}

/** pre-execute 监听器形状. */
type PreExecuteListener = (
  exec: ToolExecution,
  next: () => Promise<PreToolDecision>,
) => Promise<PreToolDecision>

/** 最小 Host 上下文替身: 只提供插件真正使用到的服务面. */
interface StubContext {
  ctx: Context
  tools: ToolDefinition[]
  listeners: Record<string, ((...args: never[]) => unknown)[]>
  budget: (agent: { session: { id: string } }) => string
  guard: ToolGuard
}

/**
 * 收集工具, 等待预算提示和策略监听器, 可选接入审批替身.
 * @returns 替身上下文与收集到的注册项.
 */
function stubContext(approval?: { request: () => Promise<string> }): StubContext {
  const tools: ToolDefinition[] = []
  const listeners: StubContext['listeners'] = {}
  let text: (context: { agent: { session: { id: string } } }) => string
  let guard: ToolGuard
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    get: (name: string) => name === 'approval' ? approval : undefined,
    systemPrompt: { context: (section: { text: typeof text }) => { text = section.text } },
    inject: (deps: string[], callback: (scope: unknown) => void) => {
      if (deps.every(dep => dep === 'systemPrompt')) callback(ctx)
    },
    tools: {
      register: (tool: ToolDefinition) => { tools.push(tool) },
      guard: (check: ToolGuard) => { guard = check },
    },
    on: (event: string, handler: (...args: never[]) => unknown) => {
      const bucket = listeners[event] ?? []
      bucket.push(handler)
      listeners[event] = bucket
    },
    effect: (fn: () => (() => void) | void) => fn(),
  } as unknown as Context
  return { ctx, tools, listeners, budget: agent => text({ agent }), guard: exec => guard(exec) }
}

/** 构造一次 bash 调用. */
function bashExecution(timeoutMs: number): ToolExecution {
  return {
    callId: 'call-1',
    name: 'bash',
    arguments: { command: 'sleep 600', description: '长等待', timeoutMs },
    signal: new AbortController().signal,
  } as unknown as ToolExecution
}

describe('apply', () => {
  it('导出插件名并注册申请工具与两个策略监听器', () => {
    const stub = stubContext()
    apply(stub.ctx, config())
    expect(name).toBe('dsh-limit-timeout')
    expect(stub.tools.map(tool => tool.name)).toContain(REQUEST_WAIT_EXTENSION_TOOL)
    expect(stub.listeners['tools/pre-execute']).toHaveLength(1)
    expect(stub.listeners['agent/pre-step']).toHaveLength(1)
  })

  it('未覆盖配置时使用默认上限拦截超限调用', async () => {
    const stub = stubContext()
    apply(stub.ctx, config())
    const listener = stub.listeners['tools/pre-execute'][0] as unknown as PreExecuteListener

    const denied = await listener(bashExecution(600_000), () => Promise.resolve({ kind: 'allow' }))
    expect(denied.kind).toBe('deny')
    if (denied.kind !== 'deny') throw new Error('expected deny')
    expect(denied.reason).toContain('120000 ms')
    expect(denied.reason).toContain('request_wait_extension')

    const allowed = await listener(bashExecution(30_000), () => Promise.resolve({ kind: 'allow' }))
    expect(allowed.kind).toBe('allow')
  })

  it('审批期间取消, 禁用申请或调低硬上限时不写入提额', async () => {
    for (const change of ['abort', 'disable', 'lower']) {
      const controller = new AbortController()
      const settings = config({ defaultLimitMs: 30_000, hardLimitMs: 90_000 })
      const agent = { session: { id: change } }
      const stub = stubContext({ request: async () => {
        if (change === 'abort') controller.abort()
        if (change === 'disable') settings.allowEscalation.get = () => false
        if (change === 'lower') settings.hardLimitMs.get = () => 45_000
        return 'allowed-once'
      } })
      apply(stub.ctx, settings)
      const exec = { agent, callId: 'extension', signal: controller.signal } as unknown as ToolRunContext
      await expect(stub.tools[0].execute({ durationMs: 60_000, reason: '等待构建完成' }, exec)).rejects.toThrow()
      settings.allowEscalation.get = () => true
      settings.hardLimitMs.get = () => 90_000
      expect(stub.guard({ ...bashExecution(60_000), agent } as ToolExecution)).toBeDefined()
    }
  })

  it('并发较低申请晚获批不降低已批准的等待上限, 最终守卫读取最新预算', async () => {
    let release!: (value: string) => void
    const delayed = new Promise<string>(resolve => { release = resolve })
    const request = vi.fn().mockReturnValueOnce(delayed).mockResolvedValueOnce('allowed-once')
    const stub = stubContext({ request })
    const settings = config({ defaultLimitMs: 30_000, hardLimitMs: 90_000 })
    apply(stub.ctx, settings)
    const agent = { session: { id: 'parallel' } }
    const ask = (durationMs: number) => stub.tools[0].execute({ durationMs, reason: '等待构建完成' }, {
      agent, signal: new AbortController().signal, callId: String(durationMs),
    } as unknown as ToolRunContext)
    const lower = ask(45_000)
    await expect(ask(60_000)).resolves.toMatchObject({ status: 'granted', sessionLimitMs: 60_000 })
    release('allowed-once')
    await expect(lower).resolves.toMatchObject({ status: 'already-within-limit', sessionLimitMs: 60_000 })
    const call = { ...bashExecution(60_000), agent } as ToolExecution
    expect(stub.guard(call)).toBeUndefined()
    settings.hardLimitMs.get = () => 40_000
    expect(stub.guard(call)).toBeDefined()
  })

  it('拒绝后不提额, 批准后仅发起会话可等待到新上限', async () => {
    const request = vi.fn().mockResolvedValueOnce('rejected').mockResolvedValueOnce('allowed-once')
    const stub = stubContext({ request })
    apply(stub.ctx, config({ defaultLimitMs: 30_000, hardLimitMs: 90_000 }))
    const guard = stub.listeners['tools/pre-execute'][0] as unknown as PreExecuteListener
    const tool = stub.tools.find(item => item.name === REQUEST_WAIT_EXTENSION_TOOL)!
    const agent = { session: { id: 'first' } }
    const other = { session: { id: 'second' } }
    const initial = stub.budget(agent)
    const exec = { agent, callId: 'extension', signal: new AbortController().signal } as unknown as ToolRunContext
    const ask = (durationMs: number) => tool.execute({ durationMs, reason: '等待构建完成' }, exec)
    const run = (owner: typeof agent, ms: number) => guard(
      { ...bashExecution(ms), agent: owner } as ToolExecution,
      async () => ({ kind: 'allow' }),
    )
    await expect(ask(90_001)).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
    await expect(ask(60_000)).rejects.toThrow()
    expect((await run(agent, 60_000)).kind).toBe('deny')
    expect(stub.budget(agent)).toBe(initial)
    await expect(ask(60_000)).resolves.toMatchObject({ status: 'granted', sessionLimitMs: 60_000 })
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ agent, callId: exec.callId, toolName: tool.name }))
    expect((await run(agent, 60_000)).kind).toBe('allow')
    expect((await run(agent, 60_001)).kind).toBe('deny')
    expect((await run(other, 60_000)).kind).toBe('deny')
    expect(stub.budget(agent)).not.toBe(initial)
    expect(stub.budget(other)).toBe(initial)
  })
})
