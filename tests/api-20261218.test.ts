import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import type { AxiosAdapter } from 'axios'
import { AxiosError } from 'axios'
import { Bot } from '@/bot'
import { ApiError } from '@/errors'
import { ReceiverFactory, ReceiverMode } from '@/receivers'
import { segment } from '@/segment'
import { createFakeRequest } from './fake-http'
import type { FakeCall } from './fake-http'

// 覆盖 2026-11-17 ~ 2026-12-18 平台更新：群公告、群机器人状态事件、自动建议、群消息私聊回复、错误码。

afterEach(() => {
    ReceiverFactory.clearAll()
})

function createBot(handler?: (call: FakeCall) => { status?: number; data?: unknown }) {
    const bot = new Bot({
        appid: `test-${Date.now()}-${Math.random()}`,
        secret: 'secret',
        mode: ReceiverMode.WEBSOCKET,
        logLevel: 'off',
        handleProcessErrors: false,
        groupMemberCache: true,
    })
    const fake = createFakeRequest(handler ?? (() => ({ data: { id: 'sent' } })))
    bot.request.defaults.adapter = fake.request.defaults.adapter
    return { bot, calls: fake.calls }
}

function dispatch(bot: Bot, t: string, d: Record<string, unknown>) {
    bot.dispatchEvent(t, { op: 0, s: 1, t, id: `evt-${t}`, d })
}

const base = { timestamp: 1796119332, group_openid: 'g', op_member_openid: 'op' }

test('group announces are paged through query params', async () => {
    const body = { announces: [{ type: 'instruction', content: 'x' }], next_cursor: '' }
    const { bot, calls } = createBot(() => ({ data: body }))
    assert.deepEqual(await bot.getGroupAnnounces('g', { cursor: 'c', limit: 10 }), body)
    assert.equal(calls[0].method, 'get')
    assert.equal(calls[0].url, '/v2/groups/g/announces')
    assert.deepEqual(calls[0].params, { cursor: 'c', limit: 10 })
})

test('group bot status events expose official fields and bubble to notice.group', () => {
    const { bot } = createBot()
    const bubbled: string[] = []
    let checked = 0
    bot.on('notice.group', e => { bubbled.push(e.sub_type) })
    bot.on('notice.group.bot_proactive_msg_change', e => {
        assert.deepEqual([e.group_id, e.operator_id, e.time, e.bot_openid], ['g', 'op', 1796119332, 'b'])
        assert.deepEqual([e.allow_proactive_msg, e.previous_allow_proactive_msg], [false, true])
        checked++
    })
    bot.on('notice.group.bot_recv_scope_change', e => {
        assert.deepEqual([e.recv_msg_setting, e.previous_recv_msg_setting], ['all', 'only_mention'])
        assert.equal(e.event_id, 'evt-GROUP_BOT_RECV_SCOPE_CHANGE')
        checked++
    })
    bot.on('notice.group.bot_permission_change', e => {
        assert.deepEqual(e.changes, [{ permission: 'recall_others_message', enabled: true }])
        checked++
    })
    bot.on('notice.group.member_role_change', e => {
        assert.deepEqual([e.user_id, e.member_role, e.previous_member_role, e.admin_permissions], ['m', 'admin', 'member', []])
        checked++
    })

    dispatch(bot, 'GROUP_BOT_PROACTIVE_MSG_CHANGE', { ...base, bot_openid: 'b', allow_proactive_msg: false, previous_allow_proactive_msg: true })
    dispatch(bot, 'GROUP_BOT_RECV_SCOPE_CHANGE', { ...base, bot_openid: 'b', recv_msg_setting: 'all', previous_recv_msg_setting: 'only_mention' })
    dispatch(bot, 'GROUP_BOT_PERMISSION_CHANGE', { ...base, bot_openid: 'b', changes: [{ permission: 'recall_others_message', enabled: true }] })
    dispatch(bot, 'GROUP_MEMBER_ROLE_CHANGE', { ...base, member_openid: 'm', member_role: 'admin', previous_member_role: 'member' })

    assert.equal(checked, 4)
    assert.deepEqual(bubbled, ['bot_proactive_msg_change', 'bot_recv_scope_change', 'bot_permission_change', 'member_role_change'])
})

test('member role change refreshes the cached member', async () => {
    let role = 'member'
    const { bot } = createBot(call => call.url.endsWith('/members/m')
        ? { data: { member_openid: 'm', member_role: role } }
        : { data: { members: [{ member_openid: 'm', member_role: role }], next_cursor: '' } })
    await bot.group('g').members()
    role = 'admin'
    dispatch(bot, 'GROUP_MEMBER_ROLE_CHANGE', { ...base, member_openid: 'm', member_role: 'admin', previous_member_role: 'member' })
    assert.equal((await bot.group('g').members())[0].member_role, 'admin')
})

test('suggestPrompt is sent with private text and markdown messages', async () => {
    const { bot, calls } = createBot()
    await bot.sendPrivateMessage('u', '你好', undefined, { suggestPrompt: ['a', { text: 'b' }] })
    await bot.sendPrivateMessage('u', segment.markdown('# hi'), undefined, { suggestPrompt: ['a'] })
    assert.deepEqual((calls[0].data as any).suggest_prompt, [{ text: 'a' }, { text: 'b' }])
    assert.deepEqual((calls[1].data as any).suggest_prompt, [{ text: 'a' }])
})

test('suggestPrompt rejects unsupported targets, types and values before sending', async () => {
    const { bot, calls } = createBot()
    const card = segment.card({ title: 't', description: 'd', url: 'https://a.b', pic_url: 'https://a.b/c.png' })
    await assert.rejects(bot.sendGroupMessage('g', 'x', undefined, { suggestPrompt: ['a'] }), TypeError)
    await assert.rejects(bot.sendPrivateMessage('u', card, undefined, { suggestPrompt: ['a'] }), TypeError)
    await assert.rejects(bot.sendPrivateMessage('u', 'x', undefined, { suggestPrompt: ['a', 'b', 'c', 'd'] }), RangeError)
    await assert.rejects(bot.sendPrivateMessage('u', 'x', undefined, { suggestPrompt: [' '] }), TypeError)
    assert.equal(calls.length, 0)
})

test('stream ends with input_state 20 when suggestions are attached', async () => {
    const { bot, calls } = createBot()
    const stream = bot.createPrivateStream('u', { msgId: 'mid' })
    await stream.write('one')
    await stream.end('two', ['继续'])
    const sent = calls.map(call => call.data as any)
    assert.deepEqual(sent.map(p => [p.input_state, p.index, p.content_raw]), [[1, 0, 'one'], [1, 1, 'two'], [20, 2, '']])
    assert.equal(sent[1].suggest_prompt, undefined)
    assert.deepEqual(sent[2].suggest_prompt, [{ text: '继续' }])
    await assert.rejects(stream.write('x'), /已结束/)
})

test('replyPrivate answers the group message sender with the group msg_id', async () => {
    const { bot, calls } = createBot()
    const sent = new Promise((resolve, reject) => {
        bot.on('message.group.at', e => { e.replyPrivate('hi').then(resolve, reject) })
    })
    dispatch(bot, 'GROUP_AT_MESSAGE_CREATE', {
        id: 'group-mid', content: 'x', group_openid: 'g', timestamp: '2026-12-18T10:00:00+08:00',
        author: { id: 'sender', member_openid: 'sender' },
    })
    await sent
    assert.equal(calls[0].url, '/v2/users/sender/messages')
    assert.equal((calls[0].data as any).msg_id, 'group-mid')
})

function failingBot(status: number, data: unknown) {
    const { bot } = createBot()
    const adapter: AxiosAdapter = async config => {
        throw new AxiosError('failed', undefined, config, undefined, { data, status, statusText: 'Bad', headers: {}, config })
    }
    bot.request.defaults.adapter = adapter
    return bot
}

test('failed calls reject with ApiError carrying err_code', async () => {
    const bot = failingBot(400, { err_code: 40064009, message: '消息已被其他成员撤回', trace_id: 'trace' })
    await assert.rejects(bot.recallGroupMessage('g', 'm'), (error: unknown) => {
        assert.ok(error instanceof ApiError)
        assert.deepEqual([error.code, error.status, error.traceId, error.retryable], [40064009, 400, 'trace', false])
        assert.match(error.message, /code\(40064009\)/)
        return true
    })
})

test('ApiError falls back to code then HTTP status, and marks official retryable codes', async () => {
    const read = (status: number, data: unknown) =>
        failingBot(status, data).recallGroupMessage('g', 'm').then(() => assert.fail(), (e: ApiError) => [e.code, e.retryable])
    assert.deepEqual(await read(400, { code: 11253, message: 'x' }), [11253, false])
    assert.deepEqual(await read(502, { message: 'x' }), [502, false])
    assert.deepEqual(await read(500, { err_code: 50065001 }), [50065001, true])
    assert.deepEqual(await read(401, { err_code: 40011027 }), [40011027, true])
})
