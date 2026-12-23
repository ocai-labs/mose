// Chinese UI text, keyed by the English message (lib/i18n.ts); zh, zh-CN and zh-TW all read it. A missing key shows
// English. One file per part of the page; a key lives in one of them (test/i18n.test.ts checks).
import { account } from './account.ts';
import { app } from './app.ts';
import { browser } from './browser.ts';
import { chat } from './chat.ts';
import { conversations } from './conversations.ts';
import { goals } from './goals.ts';
import { ideas } from './ideas.ts';
import { library } from './library.ts';
import { panel } from './panel.ts';
import { preview } from './preview.ts';
import { requests } from './requests.ts';
import { search } from './search.ts';
import { settings } from './settings.ts';
import { systemFiles } from './system-files.ts';
import { voice } from './voice.ts';

export const zhParts: Readonly<Record<string, Record<string, string>>> = {
  account,
  app,
  browser,
  chat,
  conversations,
  goals,
  ideas,
  library,
  panel,
  preview,
  requests,
  search,
  settings,
  systemFiles,
  voice,
};

export const zh: Record<string, string> = Object.assign({}, ...Object.values(zhParts));
