import type { Quotable } from '@/elements'

export type StreamInputMode = 'append' | 'replace'
export type StreamContentType = 'text' | 'markdown'
/** 1=生成中，10=生成结束，11=自动建议生成中，20=消息发送完成（携带自动建议时用它代替 10） */
export type StreamInputState = 1 | 10 | 11 | 20

/** 自动建议，用户点击后直接作为用户消息发送。 */
export interface SuggestPrompt {
    /** 不能为空，最多 20 个汉字 */
    text: string;
}

/** 校验并规范化自动建议：单条消息最多 3 条，每条不能为空。长度由平台校验。 */
export function normalizeSuggestPrompt(prompts: readonly (string | SuggestPrompt)[]): SuggestPrompt[] {
    const result = prompts.map(prompt => ({ text: typeof prompt === 'string' ? prompt : prompt.text }))
    if (result.length > 3) throw new RangeError('自动建议（suggest_prompt）单条消息最多 3 条')
    if (result.some(({ text }) => !text?.trim())) throw new TypeError('自动建议（suggest_prompt）内容不能为空')
    return result
}

/**
 * 单聊流式消息请求体。
 * @see https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_stream_messages.post.html
 */
export interface StreamMessagePayload {
    input_mode?: StreamInputMode;
    input_state?: StreamInputState;
    index?: number;
    content_type?: StreamContentType;
    content_raw?: string;
    event_id?: string;
    msg_id?: string;
    stream_msg_id?: string;
    msg_seq?: number;
    is_wakeup?: boolean;
    /** 自动建议，仅 input_state=20 时携带 */
    suggest_prompt?: SuggestPrompt[];
}

export interface StreamMessageExtInfo {
    ref_idx?: string;
}

export interface StreamMessageResult {
    id: string;
    timestamp: string;
    ext_info?: StreamMessageExtInfo;
    remain_msg_len?: number;
}

export interface CreatePrivateStreamOptions {
    source?: Quotable;
    msgId?: string;
    eventId?: string;
    contentType?: StreamContentType;
    /** 默认 append。replace 时每次下发当前全文，且必须以上游已下发前缀开头 */
    inputMode?: StreamInputMode;
    msgSeq?: number;
    isWakeup?: boolean;
    /** 结束时附带的自动建议，最多 3 条；也可在 `end` 时传入 */
    suggestPrompt?: readonly (string | SuggestPrompt)[];
}

type StreamSender = (payload: StreamMessagePayload) => Promise<StreamMessageResult>

function compactPayload(payload: StreamMessagePayload): StreamMessagePayload {
    return Object.fromEntries(
        Object.entries(payload).filter(([, value]) => value !== undefined)
    ) as StreamMessagePayload
}

/**
 * 单聊流式消息会话。同一会话共用 stream_msg_id，index 从 0 递增。
 */
export class PrivateMessageStream {
    streamMsgId?: string
    index = 0
    private sentContent = ''
    private finished = false

    constructor(
        private sendChunk: StreamSender,
        private options: CreatePrivateStreamOptions
    ) {}

    /** 写入一截内容（input_state=1） */
    async write(chunk: string): Promise<StreamMessageResult> {
        return this.dispatch(chunk, 1)
    }

    /**
     * 结束流式输出（input_state=10）。replace 模式下可只传最终全文的新增后缀。
     * 携带自动建议时，按官方要求先发完正文，再以 input_state=20 结束。
     */
    async end(chunk = '', suggestPrompt = this.options.suggestPrompt): Promise<StreamMessageResult> {
        if (!suggestPrompt?.length) return this.dispatch(chunk, 10)
        const prompts = normalizeSuggestPrompt(suggestPrompt)
        if (chunk) await this.dispatch(chunk, 1)
        return this.dispatch('', 20, prompts)
    }

    private async dispatch(chunk: string, inputState: StreamInputState, suggestPrompt?: SuggestPrompt[]): Promise<StreamMessageResult> {
        if (this.finished) {
            throw new Error('流式消息已结束')
        }

        const inputMode = this.options.inputMode ?? 'append'
        const contentRaw = inputMode === 'replace' ? `${this.sentContent}${chunk}` : chunk
        // is_wakeup（互动召回）与 msg_id / event_id 互斥
        const wakeup = this.options.isWakeup === true
        const msgId = wakeup ? undefined : this.options.msgId ?? this.options.source?.id
        const eventId = wakeup || msgId ? undefined : this.options.eventId ?? this.options.source?.event_id
        const result = await this.sendChunk(compactPayload({
            input_mode: inputMode,
            input_state: inputState,
            index: this.index,
            content_type: this.options.contentType ?? 'text',
            content_raw: contentRaw,
            // msg_id 与 event_id 二选一，优先使用消息 ID
            msg_id: msgId,
            event_id: eventId,
            stream_msg_id: this.streamMsgId,
            msg_seq: this.options.msgSeq,
            is_wakeup: this.options.isWakeup,
            suggest_prompt: suggestPrompt,
        }))

        this.streamMsgId = result.id
        this.index += 1
        this.sentContent = inputMode === 'replace' ? contentRaw : `${this.sentContent}${chunk}`
        if (inputState === 10 || inputState === 20) this.finished = true
        return result
    }
}
