import { z } from "zod";

const identifier = z.string().min(1).max(64);
const integrationSchema = z.record(
  z.string().regex(/^[a-z0-9_-]{1,40}$/),
  z
    .object({
      workspaceId: identifier,
      mailboxId: identifier,
      ruleId: identifier,
      secret: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
);

export function getBookingIntegration(name: string) {
  const parsed = integrationSchema.safeParse(
    JSON.parse(process.env.AUTOMATION_BOOKING_INTEGRATIONS ?? "{}"),
  );
  if (!parsed.success)
    throw new Error("Invalid booking integration configuration.");
  return Object.hasOwn(parsed.data, name) ? parsed.data[name] : undefined;
}
