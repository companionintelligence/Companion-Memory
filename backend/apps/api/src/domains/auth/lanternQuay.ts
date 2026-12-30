import { z } from 'zod/v3';

const actors = ['rose', 'nell', 'felix', 'hugo', 'nadia', 'liv'] as const;

const notebook = (bytes: number) =>
  z
    .string()
    .refine((text) => {
      // JSONB cannot store an embedded NUL or an unpaired UTF-16 surrogate.
      const encoded = Buffer.from(text);

      return encoded.length <= bytes && !encoded.includes(0) && encoded.toString() === text;
    })
    .nullable();

const bond = z.number().int().min(0).max(9999);
const revision = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1);

// Homes validates each notebook's version and story rules. Memory never
// imports the residents' words as facts about the person or their contacts.
export const lanternQuayCheckpoint = z
  .object({
    version: z.literal(1),
    life: notebook(512 * 1024),
    festival: notebook(16 * 1024),
    encounters: notebook(16 * 1024),
    bookmark: z
      .object({
        district: z.enum(['village', 'city']),
        view: z.enum(['story', 'festival', 'workplace']),
        resident: z.enum(actors),
      })
      .strict(),
    relationships: z
      .object({
        rose: bond,
        nell: bond,
        felix: bond,
        hugo: bond,
        nadia: bond,
        liv: bond,
      })
      .strict(),
  })
  .strict();

export const lanternQuayOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('load') }).strict(),
  z.object({ op: z.literal('save'), revision, checkpoint: lanternQuayCheckpoint }).strict(),
  z.object({ op: z.literal('erase'), revision }).strict(),
  z.object({ op: z.literal('disconnect') }).strict(),
]);

export type LanternQuayCheckpoint = z.infer<typeof lanternQuayCheckpoint>;
export type LanternQuayOperation = z.infer<typeof lanternQuayOperation>;
