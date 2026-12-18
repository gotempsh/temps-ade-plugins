import { describe, expect, test } from 'bun:test'
import { LoginSessions, memoryStore, repoKey, upsertInstance } from '../src'
import { fakeFetch } from './fixtures'

describe('repoKey', () => {
  test('every remote form of one repository gives the same key', () => {
    for (const r of [
      'git@github.com:acme/shop.git',
      'https://github.com/acme/shop',
      'https://user:tk_secret@github.com/Acme/Shop.git',
      'ssh://git@github.com/acme/shop.git',
    ]) {
      expect(repoKey(r, '/x')).toBe('github.com/acme/shop')
    }
  })

  test('a port in an ssh URL is kept; no remote falls back to the path', () => {
    expect(repoKey('ssh://git@git.acme.dev:2222/acme/shop.git', null)).toBe('git.acme.dev:2222/acme/shop')
    expect(repoKey(null, '/work/shop')).toBe('path:/work/shop')
    expect(repoKey(null, null)).toBeNull()
  })
})

describe('upsertInstance', () => {
  test('same server updates the existing instance instead of adding another', async () => {
    const store = memoryStore()
    const a = await upsertInstance(store, { serverUrl: 'https://temps.test/', token: 'tk_1' })
    const b = await upsertInstance(store, { serverUrl: 'https://temps.test/api', token: 'tk_2', email: 'me@x' })
    expect(b.id).toBe(a.id)
    expect(await store.list()).toEqual([{ id: a.id, name: 'temps.test', serverUrl: 'https://temps.test', email: 'me@x', minted: false }])
    expect(store.tokens.get(a.id)).toBe('tk_2')
  })
})

describe('LoginSessions', () => {
  function sessions(poll: () => unknown) {
    let now = 0
    const f = fakeFetch({
      'POST /auth/cli/device/start': () => ({ device_code: 'dev', user_code: 'ABCD-1234', verification_uri: 'https://t/cli-login', verification_uri_complete: 'https://t/cli-login/ABCD-1234', expires_in: 60, interval: 2 }),
      'POST /auth/cli/device/poll': poll as () => unknown,
    })
    const store = memoryStore()
    const s = new LoginSessions(store, { clientName: 'test', fetch: f.fetch, now: () => now })
    return { s, store, f, at: (t: number) => void (now = t) }
  }

  test('respects the interval, slows down when asked, then saves the approved instance', async () => {
    const answers = [{ status: 'slow_down' }, { status: 'authorization_pending' }, { status: 'approved', api_key: 'tk_new', email: 'e@x', role: 'admin', key_prefix: 'tk', user_id: 1 }]
    const { s, store, f, at } = sessions(() => answers.shift())
    const { loginId, state } = await s.start('https://t', 'Prod')
    expect(state).toMatchObject({ status: 'pending', userCode: 'ABCD-1234', verificationUrl: 'https://t/cli-login/ABCD-1234' })
    expect(f.calls.at(-1)!.body).toEqual({ client_name: 'test' })

    expect((await s.poll(loginId)).status).toBe('pending')
    expect(f.calls.length).toBe(1) // too early: nothing sent
    at(2_000)
    expect((await s.poll(loginId)).status).toBe('pending') // slow_down: interval grows by 5 s
    at(4_000)
    await s.poll(loginId)
    expect(f.calls.length).toBe(2)
    at(8_999)
    expect((await s.poll(loginId)).status).toBe('pending')
    expect(f.calls.length).toBe(2) // 2 s + 7 s not yet reached
    at(9_000)
    expect((await s.poll(loginId)).status).toBe('pending') // authorization_pending
    at(16_000)
    const done = await s.poll(loginId)
    expect(done).toMatchObject({ status: 'approved', apiKey: 'tk_new', instance: { name: 'Prod', email: 'e@x', minted: true } })
    const [saved] = await store.list()
    expect(store.tokens.get(saved!.id)).toBe('tk_new')
  })

  test('a relative approval link from Temps becomes a full URL on that server', async () => {
    const f = fakeFetch({
      'POST /auth/cli/device/start': () => ({ device_code: 'd', user_code: 'BDA8-95A9', verification_uri: '/cli-login', verification_uri_complete: '/cli-login/BDA8-95A9', expires_in: 60, interval: 2 }),
    })
    const s = new LoginSessions(memoryStore(), { clientName: 'test', fetch: f.fetch })
    const { state } = await s.start('https://temps.example.com/api/')
    expect(state).toMatchObject({ verificationUrl: 'https://temps.example.com/cli-login/BDA8-95A9' })
  })

  test('denied and expired end the sign-in with a message', async () => {
    const denied = sessions(() => ({ status: 'access_denied' }))
    const d = await denied.s.start('https://t')
    denied.at(2_000)
    expect(await denied.s.poll(d.loginId)).toMatchObject({ status: 'denied' })

    const slow = sessions(() => ({ status: 'authorization_pending' }))
    const e = await slow.s.start('https://t')
    slow.at(61_000)
    expect(await slow.s.poll(e.loginId)).toMatchObject({ status: 'expired' })
    expect(await slow.s.poll('nope')).toMatchObject({ status: 'failed' })
  })
})
