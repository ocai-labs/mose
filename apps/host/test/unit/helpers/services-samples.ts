// Samples of the services.* and uses.set page messages for pages.test.ts, whose host has no AI services wired, so
// it answers them `unavailable`.
import type { ClientMessageOf } from '@mose/protocol';

export const SERVICES_SAMPLES: {
  [K in
    | 'services.get'
    | 'services.add'
    | 'services.update'
    | 'services.remove'
    | 'services.listModels'
    | 'uses.set']: ClientMessageOf<K>;
} = {
  'services.get': { t: 'services.get', requestId: 'x-services.get' },
  'services.add': {
    t: 'services.add',
    requestId: 'x-services.add',
    preset: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-key',
  },
  'services.update': { t: 'services.update', requestId: 'x-services.update', id: 's1' },
  'services.remove': { t: 'services.remove', requestId: 'x-services.remove', id: 's1' },
  'services.listModels': { t: 'services.listModels', requestId: 'x-services.listModels', id: 's1' },
  'uses.set': { t: 'uses.set', requestId: 'x-uses.set', use: 'chat', choice: null },
};
