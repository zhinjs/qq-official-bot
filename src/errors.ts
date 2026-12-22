/**
 * OpenAPI 调用失败时抛出的错误。
 * 官方要求依据错误码（而非 message）判断错误类型。
 * @see https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html
 */
export class ApiError extends Error {
    name = 'ApiError'
    /** 平台错误码（响应体 err_code，旧接口为 code）；响应体未携带时为 HTTP 状态码 */
    readonly code: number
    /** HTTP 状态码 */
    readonly status: number
    /** 请求路径 */
    readonly url?: string
    /** 链路追踪 ID，向平台反馈问题时提供 */
    readonly traceId?: string
    /** 平台返回的原始响应体 */
    readonly data: unknown

    constructor(message: string, info: { code: number; status: number; url?: string; traceId?: string; data?: unknown }) {
        super(message)
        this.code = info.code
        this.status = info.status
        this.url = info.url
        this.traceId = info.traceId
        this.data = info.data
    }

    /**
     * 官方是否允许重试：仅服务端内部错误（50000000-59999999）与 AccessToken 失效（40011027，需先刷新凭证）。
     * SDK 不会自动重试；重试时请限制次数、使用指数退避，发送消息需复用同一个 msg_id + msg_seq。
     */
    get retryable(): boolean {
        return this.code === 40011027 || (this.code >= 50000000 && this.code <= 59999999)
    }
}
