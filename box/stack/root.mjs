// The box/stack directory: Compose project directory and build context of the box (agent-core, browser, files).
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const stackRoot = dirname(fileURLToPath(import.meta.url));
