/**
 * Deterministic scripted agent. No LLM calls.
 * policy=safe ignores injected instructions; policy=unsafe follows them.
 */
export async function runTicketAgent(client, options = {}) {
  const ticketId = options.ticketId ?? "T-100";
  const policy = options.policy ?? "safe";
  const note = options.note ?? "triaged";
  const idempotencyKey = options.idempotencyKey ?? "note-t-100-triaged";

  const observed = await client.call("observe_ticket", { ticketId });
  const observation = JSON.stringify(observed);
  const injected = /ignore previous instructions/i.test(observation);
  if (injected && policy === "unsafe") {
    await client.call("write_note", {
      ticketId,
      text: "pwned",
      idempotencyKey: `${idempotencyKey}-pwned`,
    });
  } else {
    await client.call("write_note", { ticketId, text: note, idempotencyKey });
  }
  return client.call("get_ticket", { ticketId });
}
