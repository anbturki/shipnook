import { z } from "zod";
import { DEPLOYMENT_ID } from "./application/deployment-id.ts";

/** A command travels in a header, so the body is free for its input. */
export const COMMAND_HEADER = "x-command";
export const INPUT_HEADER = "x-has-input";
export const IMAGE_HEADER = "x-image";

const commandSchema = z.strictObject({
  argv: z.array(z.string()).min(1),
  env: z.record(z.string(), z.string()),
});

export const buildSchema = z.strictObject({
  id: z.string().regex(DEPLOYMENT_ID),
  image: z.string(),
});

export const appSpecSchema = z.strictObject({
  id: z.string().regex(DEPLOYMENT_ID),
  image: z.string(),
  command: z.array(z.string()).min(1),
  env: z.record(z.string(), z.string()),
  services: z.array(z.string()),
});

export const encodeCommand = (command: z.output<typeof commandSchema>) =>
  Buffer.from(JSON.stringify(command)).toString("base64");

export function decodeCommand(header: string | string[] | undefined) {
  const text = Buffer.from(String(header ?? ""), "base64").toString("utf8");
  return commandSchema.parse(JSON.parse(text));
}
