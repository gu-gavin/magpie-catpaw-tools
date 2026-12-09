import { test, expect } from "bun:test"
import { CatPawToolsAuthPlugin, _internal } from "./core.mjs"

test("a stalled client does not drain the upstream turn and cancellation closes it", async () => {
  const original = globalThis.fetch
  let pulls = 0, cancelled = false
  globalThis.fetch = async url => {
    if (!String(url).endsWith("/conversation/turn")) return new Response('{"code":0,"data":{"conversationId":"memory-test"}}')
    return new Response(new ReadableStream({
      pull(controller) {
        pulls++
        if (pulls > 1000) return controller.close()
        controller.enqueue(new TextEncoder().encode(`data:${JSON.stringify({ message: { type: "assistant", messageId: "m", model: "x", content: [{ type: "text", text: "x".repeat(pulls) }] } })}\n\n`))
      },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  }
  try {
    _internal.forgetRateLimit()
    const { auth } = await CatPawToolsAuthPlugin()
    const options = await auth.loader(async () => ({ type: "oauth", source: "manual", access: "memory-test" }))
    const response = await options.fetch("https://example.invalid/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "longcat-2.0", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    const stalledPulls = pulls
    await response.body.cancel()
    expect(stalledPulls).toBeLessThanOrEqual(2)
    expect(cancelled).toBe(true)
  } finally { globalThis.fetch = original }
})

test("streaming without a caller signal keeps the default turn timeout", async () => {
  const originalFetch = globalThis.fetch
  const originalTimeout = AbortSignal.timeout
  const timeout = new AbortController()
  let timeoutMs, turnSignal, response
  AbortSignal.timeout = ms => { timeoutMs = ms; return timeout.signal }
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith("/conversation/turn")) return new Response('{"code":0,"data":{"conversationId":"timeout-test"}}')
    turnSignal = init.signal
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data:{"message":{"messageId":"m","content":[{"type":"text","text":"OK"}]}}\n\n')) },
    }))
  }
  try {
    _internal.forgetRateLimit()
    const { auth } = await CatPawToolsAuthPlugin()
    const options = await auth.loader(async () => ({ type: "oauth", source: "manual", access: "timeout-test" }))
    response = await options.fetch("https://example.invalid/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "longcat-2.0", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    expect(timeoutMs).toBe(15 * 60_000)
    timeout.abort(new DOMException("Turn timed out", "TimeoutError"))
    expect(turnSignal.aborted).toBe(true)
    expect(await response.text()).toContain("data: [DONE]")
  } finally {
    if (response && !response.bodyUsed) await response.body.cancel()
    globalThis.fetch = originalFetch
    AbortSignal.timeout = originalTimeout
  }
})

test("cancelling while a streaming error is being decoded does not reject the producer", async () => {
  const originalFetch = globalThis.fetch
  const originalJson = Response.prototype.json
  let entered, resume
  const decoding = new Promise(resolve => { entered = resolve })
  const proceed = new Promise(resolve => { resume = resolve })
  Response.prototype.json = async function(...args) {
    if (this.status >= 400) { entered(); await proceed }
    return originalJson.apply(this, args)
  }
  globalThis.fetch = async url => String(url).endsWith("/conversation/turn")
    ? new Response('data:{"error":{"message":"upstream failed","status":500}}\n\n')
    : new Response('{"code":0,"data":{"conversationId":"cancel-error-test"}}')
  try {
    _internal.forgetRateLimit()
    const { auth } = await CatPawToolsAuthPlugin()
    const options = await auth.loader(async () => ({ type: "oauth", source: "manual", access: "cancel-error-test" }))
    const response = await options.fetch("https://example.invalid/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "longcat-2.0", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    await decoding
    await response.body.cancel()
    resume()
    await new Promise(resolve => setTimeout(resolve, 20))
  } finally {
    resume()
    globalThis.fetch = originalFetch
    Response.prototype.json = originalJson
  }
})
