import type { EmailMessage, EmailProvider } from "../../../packages/player-contracts/src/index.ts";

export class HttpEmailProvider implements EmailProvider {
  private readonly url: string;
  private readonly apiKey: string;

  constructor(options: { webhookUrl: string; apiKey: string; fetchImpl?: typeof fetch }) {
    const url = new URL(options.webhookUrl);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
      throw new Error("EMAIL_WEBHOOK_URL must use HTTPS (HTTP is only allowed for loopback development)");
    }
    if (!options.apiKey) throw new Error("EMAIL_API_KEY is required when EMAIL_WEBHOOK_URL is configured");
    this.url = url.toString();
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private readonly fetchImpl: typeof fetch;

  async isConfigured(): Promise<boolean> { return true; }

  async send(message: EmailMessage): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
    } catch {
      throw new Error("MAIL_SEND_FAILED");
    }
    if (!response.ok) throw new Error("MAIL_SEND_FAILED");
  }
}

type SmtpTransport = { sendMail(message: EmailMessage & { from: string }): Promise<unknown> };
interface NodemailerModule {
  createTransport(options: unknown): SmtpTransport;
}

/** Optional adapter: nodemailer is not bundled and no response/credential details are logged. */
export class SmtpEmailProvider implements EmailProvider {
  private readonly url: string;
  private readonly from: string;
  private transportPromise?: Promise<SmtpTransport>;

  constructor(options: { smtpUrl: string; from: string }) {
    const url = new URL(options.smtpUrl);
    if (!["smtp:", "smtps:"].includes(url.protocol)) throw new Error("SMTP_URL must use smtp: or smtps:");
    if (!options.from.trim()) throw new Error("SMTP_FROM is required when SMTP_URL is configured");
    this.url = options.smtpUrl;
    this.from = options.from.trim();
  }

  async isConfigured(): Promise<boolean> {
    try { await import("nodemailer" as string); return true; } catch { return false; }
  }

  private async transport(): Promise<SmtpTransport> {
    this.transportPromise ??= (async () => {
      const moduleName = "nodemailer";
      let module: NodemailerModule;
      try {
        const loaded = await import(moduleName) as NodemailerModule & { default?: NodemailerModule };
        module = loaded.default ?? loaded;
      } catch {
        throw new Error("MAIL_NOT_CONFIGURED: nodemailer is not installed; install it to use SMTP");
      }
      return module.createTransport({ url: this.url });
    })();
    return this.transportPromise;
  }

  async send(message: EmailMessage): Promise<void> {
    try {
      const transport = await this.transport();
      await transport.sendMail({ ...message, from: this.from });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("MAIL_NOT_CONFIGURED")) throw error;
      throw new Error("MAIL_SEND_FAILED");
    }
  }
}
