import { defineConfig } from 'vitest/config';
import type { TestSpecification } from 'vitest/node';

// `test:docker`: files, isolation and browser share one Compose stack (test/stack.ts),
// one file at a time in this order. Isolation runs before browser so the browser
// profile canaries it reads are still first-start values.
const order = ['test/files/', 'test/isolation/', 'test/browser/'];
const rank = (file: TestSpecification) =>
  order.findIndex(prefix => file.moduleId.replaceAll('\\', '/').includes(`/${prefix}`));

export default defineConfig({
  test: {
    include: order.map(prefix => `${prefix}**/*.test.ts`),
    globalSetup: ['test/stack.ts'],
    fileParallelism: false,
    hookTimeout: 300_000,
    teardownTimeout: 180_000,
    sequence: {
      sequencer: class {
        shard(files: TestSpecification[]) {
          return files;
        }
        sort(files: TestSpecification[]) {
          return files.toSorted((a, b) => rank(a) - rank(b));
        }
      },
    },
  },
});
