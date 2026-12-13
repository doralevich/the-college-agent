// Transactional mail transport.
//
// The site's send code was written against Mandrill's HTTP API. This module
// lets the same calls go out over SMTP instead (xCloud Mail Delivery), without
// rewriting each caller's message building or result handling:
//
//   - When SMTP_HOST, SMTP_USER and SMTP_PASS are all set, mailFetch() sends the
//     Mandrill-shaped message over SMTP and answers with a Mandrill-shaped
//     result, one entry per recipient.
//   - When they are not set, mailFetch() is a plain fetch() to Mandrill, exactly
//     as before. So this is safe to deploy before the SMTP variables exist, and
//     removing them switches back.
//
// Env: SMTP_HOST, SMTP_PORT (default 587), SMTP_USER, SMTP_PASS.
// Optional SMTP_FROM replaces the From address, for a site whose own domain is
// not verified with the SMTP provider yet.

import nodemailer from "nodemailer";

type Recipient = { email: string; name?: string; type?: "to" | "cc" | "bcc" };

type MandrillMessage = {
  from_email?: string;
  from_name?: string;
  to?: Recipient[];
  bcc_address?: string;
  subject?: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  preserve_recipients?: boolean;
  attachments?: { type?: string; name: string; content: string }[];
};

type Result = {
  email: string;
  status: "sent" | "rejected";
  reject_reason: string | null;
  _id?: string;
};

export function smtpConfigured(): boolean {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

/** What callers use in place of MANDRILL_API_KEY: non-empty when mail can be sent. */
export function mailKey(): string {
  return smtpConfigured() ? "smtp" : process.env.MANDRILL_API_KEY || "";
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const address = (r: Recipient) => (r.name ? { name: r.name, address: r.email } : r.email);

/** Drop-in for fetch() on Mandrill's messages/send endpoint. */
export async function mailFetch(url: string, init: RequestInit): Promise<Response> {
  if (!smtpConfigured()) return fetch(url, init);

  if (url.includes("send-template")) {
    return json(501, {
      status: "error",
      name: "Smtp_No_Templates",
      message: "Mandrill-hosted templates cannot be sent over SMTP",
    });
  }

  let message: MandrillMessage;
  try {
    message = (JSON.parse(String(init.body ?? "{}")) as { message?: MandrillMessage }).message ?? {};
  } catch {
    return json(400, { status: "error", name: "Bad_Request", message: "Unreadable message body" });
  }

  const all = message.to ?? [];
  const to = all.filter((r) => !r.type || r.type === "to");
  const cc = all.filter((r) => r.type === "cc");
  const bcc = all.filter((r) => r.type === "bcc");
  if (message.bcc_address) bcc.push({ email: message.bcc_address, type: "bcc" });

  const port = Number(process.env.SMTP_PORT || 587);
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    // 465 is TLS from the first byte; every other port upgrades with STARTTLS.
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });

  const { "Reply-To": replyTo, ...headers } = message.headers ?? {};
  const base = {
    from: {
      name: message.from_name ?? "",
      address: process.env.SMTP_FROM || message.from_email || "",
    },
    replyTo,
    headers,
    subject: message.subject,
    text: message.text,
    html: message.html,
    attachments: message.attachments?.map((a) => ({
      filename: a.name,
      content: Buffer.from(a.content, "base64"),
      contentType: a.type,
    })),
  };

  // preserve_recipients: false means each "to" inbox gets its own copy and
  // does not see the others. Copies and blind copies ride on the first one.
  const batches =
    message.preserve_recipients === false && to.length > 1
      ? to.map((r, i) => ({ to: [r], cc: i === 0 ? cc : [], bcc: i === 0 ? bcc : [] }))
      : [{ to, cc, bcc }];

  const results: Result[] = [];
  let failures = 0;
  let lastError = "";
  for (const batch of batches) {
    const recipients = [...batch.to, ...batch.cc, ...batch.bcc];
    try {
      const info = await transport.sendMail({
        ...base,
        to: batch.to.map(address),
        cc: batch.cc.map(address),
        bcc: batch.bcc.map(address),
      });
      const accepted = new Set(
        (info.accepted ?? []).map((a) => (typeof a === "string" ? a : a.address).toLowerCase()),
      );
      for (const r of recipients) {
        const ok = accepted.has(r.email.toLowerCase());
        results.push({
          email: r.email,
          status: ok ? "sent" : "rejected",
          reject_reason: ok ? null : "smtp-rejected",
          _id: info.messageId,
        });
      }
    } catch (err) {
      failures += 1;
      lastError = err instanceof Error ? err.message : String(err);
      console.error("[mail] SMTP send failed:", lastError);
      for (const r of recipients) {
        results.push({ email: r.email, status: "rejected", reject_reason: "smtp-error" });
      }
    }
  }

  if (failures === batches.length) {
    return json(502, { status: "error", name: "Smtp_Error", message: lastError });
  }
  return json(200, results);
}
