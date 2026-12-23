// What every domain file builds its messages with. Each domain (library.ts, settings.ts, …) lists its own page→host
// and host→page messages; messages.ts joins them into the two unions.
import { z } from 'zod';

export const str = z.string();
export const opt = <T extends z.ZodType>(schema: T) => z.exactOptional(schema);

/** A wire message: `t` names its kind. */
export const tagged = <T extends string, S extends z.ZodRawShape>(t: T, shape: S) =>
  z.object({ t: z.literal(t), ...shape });

/** The kinds of a domain's messages, typed, so the host can give each one a handler. */
export const kindsOf = <M extends readonly { shape: { t: { value: string } } }[]>(
  messages: M,
): readonly M[number]['shape']['t']['value'][] => messages.map(message => message.shape.t.value);
