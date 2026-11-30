import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPlayerApi } from "./app.ts";
import { HttpEmailProvider, SmtpEmailProvider } from "./email.ts";

function configuredEmail(): HttpEmailProvider | SmtpEmailProvider | undefined {
  const webhookUrl = process.env.EMAIL_WEBHOOK_URL;
  const apiKey = process.env.EMAIL_API_KEY;
  const smtpUrl = process.env.SMTP_URL;
  const smtpFrom = process.env.SMTP_FROM;
  const configured = [webhookUrl, apiKey, smtpUrl, smtpFrom].filter((value) => value !== undefined && value !== "").length;
  if (configured === 0) return undefined;
  if (webhookUrl || apiKey) {
    if (!webhookUrl || !apiKey) throw new Error("EMAIL_WEBHOOK_URL and EMAIL_API_KEY must both be configured");
    return new HttpEmailProvider({ webhookUrl, apiKey });
  }
  if (!smtpUrl || !smtpFrom) throw new Error("SMTP_URL and SMTP_FROM must both be configured");
  return new SmtpEmailProvider({ smtpUrl, from: smtpFrom });
}

async function main(): Promise<void> {
  try {
    if (!process.env.PLAYER_SESSION_SECRET?.trim()) throw new Error("PLAYER_SESSION_SECRET is required and must contain at least 32 characters");
    const api = createPlayerApi({
      sessionSecret: process.env.PLAYER_SESSION_SECRET,
      host: process.env.PLAYER_API_HOST || "127.0.0.1",
      port: Number(process.env.PLAYER_API_PORT ?? 4100),
      origins: (process.env.PLAYER_API_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean),
      emailProvider: configuredEmail(),
    });
    const port = await api.start();
    const address = api.server.address();
    const host = typeof address === "object" && address ? address.address : process.env.PLAYER_API_HOST || "127.0.0.1";
    console.log(JSON.stringify({ service: "player-api", host, port, status: "listening" }));
    let closing = false;
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      void api.close().then(() => process.exit(0), () => process.exit(1));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    console.error(`player-api: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
