import { BadRequestException } from "@nestjs/common";
import type { z } from "zod";

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException({ code: "VALIDATION_ERROR", issues: result.error.issues.map(({ path, code, message }) => ({ path, code, message })) });
  return result.data;
}
