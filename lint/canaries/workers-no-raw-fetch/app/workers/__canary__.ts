// Known-bad: a worker calling a provider without the client. Must fail workers-no-raw-fetch.
export async function send(): Promise<Response> {
  return fetch("http://provider.invalid/send", { method: "POST" });
}
