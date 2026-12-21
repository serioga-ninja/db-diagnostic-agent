import { z } from 'zod';

const configSchema = z.object({
  AGENT_MODEL: z.string(),
  MAX_STEPS: z.coerce.number().default(10),
});

export const config = configSchema.parse(process.env);
