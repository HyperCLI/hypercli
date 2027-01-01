// The worker owns one product conversation, including its native descendants.
// Check the final request, because project configuration can override providers.
export default {
  id: "hypercli.conversation",
  async setup(ctx) {
    const sid = process.env.HYPER_SESSION_ID
    const origin = "https://api.dev.hypercli.com"
    const key = process.env.HYPER_RUNTIME_API_KEY
    if (!key || process.env.HYPER_INFERENCE_BASE !== origin ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sid ?? "")) return
    await ctx.session.hook("http.request", async event => {
      const { request } = event
      if (event.response || event.model.providerID !== "hypercli" ||
          request.method !== "POST" || request.url !== `${origin}/v1/chat/completions` ||
          request.headers.get("authorization") !== `Bearer ${key}`) return
      const headers = new Headers(request.headers)
      headers.set("X-HyperCLI-Conversation-Id", sid)
      event.response = await fetch(request, { headers, redirect: "error" })
    }, { providerID: "hypercli" })
  },
}
