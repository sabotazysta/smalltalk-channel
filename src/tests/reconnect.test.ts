// Gap #2: registered-then-close must be retried; intentional disconnect must not;
// backoff is capped. Run: bun test src/tests/reconnect.test.ts
import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test'
import IRC from 'irc-framework'
import { ConnectionPool, reconnectDelayMs, RECONNECT_MAX_MS } from '../connection-pool'

// Stub only the network-touching methods on the real Client prototype (no mock.module:
// that leaks into the other test files). Restored in afterAll.
const proto = (IRC as any).Client.prototype
const orig = { connect: proto.connect, quit: proto.quit, end: proto.end }
const stub = { instances: [] as any[], connectCalls: 0 }
beforeAll(() => {
  proto.connect = function (this: any, o: any) { stub.instances.push(this); stub.connectCalls++; this.options = { ...this.options, ...o } }
  proto.quit = function () {}
  proto.end = function () {}
})
afterAll(() => { Object.assign(proto, orig) })

const CONFIG = { host: 'irc.test', port: 6697, nick: 'bingo', tls: true }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

beforeEach(() => { stub.instances.length = 0; stub.connectCalls = 0 })

describe('self-heal after close', () => {
  test('registered-then-close is retried', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 20
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered')
    stub.instances[0].emit('close')
    await sleep(80)
    expect(stub.connectCalls).toBe(2)
  })

  test('never-registered close is still retried', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 20
    await pool.connect(CONFIG)
    stub.instances[0].emit('close')
    await sleep(80)
    expect(stub.connectCalls).toBe(2)
  })

  test('intentional disconnect is not retried', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 20
    await pool.connect(CONFIG)
    const c = stub.instances[0]
    c.emit('registered')
    await pool.disconnect('irc.test')
    c.emit('close')
    await sleep(80)
    expect(stub.connectCalls).toBe(1)
  })

  test('auto_reconnect=false alone blocks the retry', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 20
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered')
    stub.instances[0].options.auto_reconnect = false
    stub.instances[0].emit('close')
    await sleep(80)
    expect(stub.connectCalls).toBe(1)
  })

  test('consecutive failures back off; a stable registration resets the counter', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 30; pool.stableMs = 10
    await pool.connect(CONFIG)
    stub.instances[0].emit('close')          // retry in 30ms
    await sleep(50)
    expect(stub.connectCalls).toBe(2)
    stub.instances[1].emit('close')          // retry in 60ms
    await sleep(40)
    expect(stub.connectCalls).toBe(2)        // not yet
    await sleep(60)
    expect(stub.connectCalls).toBe(3)
    stub.instances[2].emit('registered')
    await sleep(30)                          // stable -> reset
    stub.instances[2].emit('close')          // back to 30ms
    await sleep(50)
    expect(stub.connectCalls).toBe(4)
  })
})

describe('backoff lifecycle', () => {
  test('disconnect during a pending backoff cancels the retry and does not throw', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 40
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered')
    stub.instances[0].emit('close')          // retry pending, connection key already gone
    await pool.disconnect('irc.test')
    await sleep(100)
    expect(stub.connectCalls).toBe(1)
  })

  test('a kill shortly after registration keeps backing off', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 30; pool.stableMs = 1000
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered'); stub.instances[0].emit('close')   // 30ms
    await sleep(50)
    expect(stub.connectCalls).toBe(2)
    stub.instances[1].emit('registered'); stub.instances[1].emit('close')   // 60ms, not reset
    await sleep(40)
    expect(stub.connectCalls).toBe(2)
    await sleep(60)
    expect(stub.connectCalls).toBe(3)
  })

  test('stable for stableMs resets the counter', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 30; pool.stableMs = 60
    await pool.connect(CONFIG)
    stub.instances[0].emit('close')          // attempt 0 -> 30ms
    await sleep(50)
    expect(stub.connectCalls).toBe(2)
    stub.instances[1].emit('registered')
    await sleep(100)                         // stays up past stableMs -> reset
    stub.instances[1].emit('close')          // back to 30ms (not 60ms)
    await sleep(50)
    expect(stub.connectCalls).toBe(3)
  })
})

describe('reconnectDelayMs', () => {
  test('doubles from base and is capped at 5 minutes', () => {
    expect(reconnectDelayMs(0)).toBe(3000)
    expect(reconnectDelayMs(1)).toBe(6000)
    expect(reconnectDelayMs(2)).toBe(12000)
    expect(reconnectDelayMs(6)).toBe(192000)
    expect(reconnectDelayMs(7)).toBe(RECONNECT_MAX_MS)
    expect(reconnectDelayMs(1000)).toBe(300000)
  })
})

describe('offline-for survives reconnect retries', () => {
  test('first drop stamp is kept across retries; registered clears it', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 20; pool.stableMs = 10_000
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered')
    stub.instances[0].emit('close')
    const first = pool.getPendingRetries()[0]
    expect(first.wasConnected).toBe(true)
    const stamp = first.disconnectedAt!
    expect(stamp).toBeInstanceOf(Date)
    await sleep(60)
    expect(stub.connectCalls).toBe(2)
    const c1 = pool.getAll()[0]
    expect(c1.wasConnected).toBe(true)
    expect(c1.disconnectedAt).toEqual(stamp)
    await sleep(30)
    stub.instances[1].emit('close')          // failed retry
    expect(pool.getPendingRetries()[0].disconnectedAt).toEqual(stamp)
    await sleep(100)
    expect(stub.connectCalls).toBe(3)
    expect(pool.getAll()[0].disconnectedAt).toEqual(stamp)
    stub.instances[2].emit('registered')
    expect(pool.getAll()[0].disconnectedAt).toBeNull()
    expect(pool.getPendingRetries()).toEqual([])
    stub.instances[2].emit('close')          // new outage gets a NEW stamp
    expect(pool.getPendingRetries()[0].disconnectedAt!.getTime()).toBeGreaterThan(stamp.getTime() - 1)
    await pool.disconnect('irc.test')
  })

  test('never-registered link stays wasConnected=false across retries', async () => {
    const pool = new ConnectionPool(); pool.retryBaseMs = 20
    await pool.connect(CONFIG)
    stub.instances[0].emit('close')
    expect(pool.getPendingRetries()[0].wasConnected).toBe(false)
    await sleep(60)
    expect(pool.getAll()[0].wasConnected).toBe(false)
    await pool.disconnect('irc.test')
  })
})

describe('reconnect watchdog (reconnecting without registered/close)', () => {
  const RECON = { attempt: 1, max_retries: 999, wait: 3000 }
  const mk = () => { const p = new ConnectionPool(); p.retryBaseMs = 20; p.reconnectWatchdogMs = 40; return p }

  test('reconnecting then silence -> watchdog forces a retry that can register', async () => {
    const pool = mk()
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered')
    stub.instances[0].emit('socket close')
    stub.instances[0].emit('reconnecting', RECON)
    await sleep(30)
    expect(stub.connectCalls).toBe(1)
    await sleep(80)
    expect(stub.connectCalls).toBe(2)
    stub.instances[1].emit('registered')
    expect(pool.getAll().length).toBe(1)
    await sleep(100)
    expect(stub.connectCalls).toBe(2)
  })

  test('registered in time -> no extra retry', async () => {
    const pool = mk()
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered')
    stub.instances[0].emit('reconnecting', RECON)
    await sleep(20)
    stub.instances[0].emit('registered')
    await sleep(120)
    expect(stub.connectCalls).toBe(1)
  })

  test('disconnect() while armed -> no retry, no leak', async () => {
    const pool = mk()
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered')
    stub.instances[0].emit('reconnecting', RECON)
    await pool.disconnect('irc.test')
    expect((pool as any).reconnectWatchdogs.size).toBe(0)
    await sleep(150)
    expect(stub.connectCalls).toBe(1)
    expect(pool.getPendingRetries().length).toBe(0)
  })

  test('close after reconnecting -> exactly one retry', async () => {
    const pool = mk()
    await pool.connect(CONFIG)
    stub.instances[0].emit('registered')
    stub.instances[0].emit('reconnecting', RECON)
    stub.instances[0].emit('close')
    expect((pool as any).reconnectWatchdogs.size).toBe(0)
    await sleep(200)
    expect(stub.connectCalls).toBe(2)
  })
})
