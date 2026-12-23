// System Files.
export const systemFiles: Record<string, string> = {
  'System files': '系统文件',
  'The agent’s memory files. You can view them and edit most directly; every save is recorded in version history.':
    'agent 的记忆文件。可以查看，大部分也能直接修改；每次保存都会记进版本历史。',
  Files: '文件',
  Refresh: '刷新',
  'Select a file on the left to view it': '在左边选一个文件查看',
  Empty: '空',
  'Read-only': '只读',
  'Back to file list': '返回文件列表',
  'Modified {time} · {size}': '修改于 {time} · {size}',
  'Version history · {count}': '版本历史 · {count}',
  'Saving…': '正在保存…',
  'Edit {name}': '编辑 {name}',
  'Not saved: {error}': '没有保存：{error}',
  'This file changed after you started editing. Reload it to see the latest version; your edit stays here to copy.':
    '开始编辑后，这个文件又有了改动。重新加载可以看到最新版本；你的修改会留在这里，方便复制。',
  'Your unsaved edit': '没有保存的修改',
  'Copy what you need, then press Edit to change the latest version.': '复制需要的部分，再点“编辑”修改最新版本。',
  'This file is large; only the beginning is shown.': '文件较大，只显示开头部分。',
  '(Empty file)': '（空文件）',
  'About this file': '关于这个文件',
  'About this file.': '关于这个文件。',
  '{meta}. {note}': '{meta}。{note}',
  'This description is not part of the file.': '这段说明不是文件内容。',
  'Version history': '版本历史',
  Current: '当前',
  'Restore this version': '恢复到这个版本',
  'Restore this version?': '恢复到这个版本？',
  Restore: '恢复',
  'Restoring replaces this file with the selected version and records a new user edit. Other files stay unchanged.':
    '恢复会用所选版本替换这个文件，并记为一次新的用户修改。其他文件不受影响。',
  // Who writes a file, and what happens to a hand edit.
  User: '用户',
  Agent: 'agent',
  'System generated': '系统生成',
  'Manual edits are kept': '手动修改会保留',
  'Manual edits are overwritten': '手动修改会被覆盖',
  'Written by: {writers}': '写入者：{writers}',
  // The host's notes about each file.
  'Persona and communication style: who the agent is, its name, how it speaks, and its principles. Loaded at the start of each conversation.':
    '人设和沟通风格：agent 是谁、叫什么、怎么说话、遵循什么原则。每次对话开始时载入。',
  'This file belongs to you; the agent changes only its Name line, when you rename it.':
    '这个文件归你所有，agent 只在你给它改名时改 Name 这一行。',
  'Working notes about you: name, preferences, recent developments, and things to avoid. Loaded at the start of each conversation.':
    '关于你的工作笔记：称呼、偏好、近况和需要避免的事。每次对话开始时载入。',
  'The agent updates this when you ask it to remember something or during nightly consolidation, building on your edits.':
    '你让 agent 记住某件事时，或在夜间整理时，agent 会在你的修改基础上更新它。',
  'Current tasks and commitments, including pending and completed items. Loaded at the start of each conversation.':
    '当前的任务和承诺，包括待办和已完成的事项。每次对话开始时载入。',
  'The agent adds, checks off, or removes entries after conversations.': '对话结束后，agent 会添加、勾选或移除条目。',
  'Procedural memory: the agent’s own guide to conventions, website and tool quirks, and lessons learned. Loaded at the start of each conversation.':
    '程序性记忆：agent 自己的做事约定、网站和工具的特殊之处、以及经验教训。每次对话开始时载入。',
  'Memory index: one line per file, describing its contents and size. The agent uses it to choose files to read. Loaded at the start of each conversation.':
    '记忆索引：每个文件一行，说明内容和大小。agent 靠它决定读哪些文件。每次对话开始时载入。',
  'Its file list is regenerated whenever memory changes; read-only.': '记忆有变化时会重新生成文件列表；只读。',
  'Candidate memories from conversations are recorded here with their trust status, then accepted or discarded during nightly consolidation. Not included in conversation context.':
    '对话中的候选记忆连同可信状态记在这里，夜间整理时采纳或丢弃。不放进对话上下文。',
  'The system parses each line and removes processed entries during consolidation, so this file is read-only. Ask the agent to forget an item in chat.':
    '系统逐行解析，整理时会移除已处理的条目，所以这个文件只读。要忘掉某条，请在聊天里告诉 agent。',
  'Proactive contact preferences: Tell me about / Never tell me about / When / How. The agent reads this before proactively messaging you.':
    '主动联系偏好：告诉我 / 不要告诉我 / 时间 / 方式。agent 主动给你发消息前会先读它。',
  'The When section must list readable time windows, one per line. The agent changes this file only when you ask in chat.':
    'When 一节必须列出能读懂的时间段，每行一个。只有你在聊天里要求时，agent 才会修改这个文件。',
  'Heartbeat checklist: one item per line, checked during the morning review. The agent only notifies you when needed. This file contains the checklist, not results.':
    '心跳检查清单：每行一项，在早间回顾时检查。只在需要时通知你。这个文件只放清单，不放结果。',
  'The agent changes this file only when you ask in chat.': '只有你在聊天里要求时，agent 才会修改这个文件。',
  'A short summary of how to work well with you. The agent distills it each night from its daily reflections and reads it at the start of each conversation, so the lessons carry over.':
    '一份"怎样和你合作"的简短摘要。agent 每晚从当天的反思里提炼，每次对话开始时都会读，好让学到的东西延续下去。',
  'Rewritten after each new reflection, building on your edits: remove a line you disagree with and it stays gone.':
    '每写一篇新的反思就重写一次，在你的修改基础上改：删掉你不同意的一行，它就不会再回来。',
  'The agent wrote this note to itself at the end of the day. It looks back on your conversations and works out what helped, what missed, and what to do differently next time. Treat it as one day’s impressions, which later days may revise. Not loaded into conversations.':
    '这是 agent 每天结束时写给自己的笔记：回顾当天的对话，想清楚哪里帮上了忙、哪里没做好、下次怎么改。只是一天的印象，之后可能会修正。不会放进对话。',
  'The numbers at the top are counted by the host, not written by the model. You can edit it at any time.':
    '开头的数字由程序统计，不是模型写的。你可以随时修改。',
  'Daily notes: key points and verified facts recorded after conversations, one file per day.':
    '每日笔记：对话后记下的要点和核实过的事实，每天一个文件。',
  'The agent only appends; it does not rewrite existing content.': 'agent 只追加，不改写已有内容。',
  'A page for an important person. Frontmatter records display_name / summary / rank / updated; the body contains Facts and History.':
    '一位重要人物的页面。开头的 frontmatter 记录 display_name / summary / rank / updated；正文包含 Facts 和 History。',
  'Maintained during nightly consolidation. Your edits are kept, though they may be merged or reworded.':
    '夜间整理时维护。你的修改会保留，但可能被合并或改写。',
  'Long-term projects: goals, progress, decisions, and next steps. Moved to archive/ when complete.':
    '长期项目：目标、进展、决定和下一步。完成后移到 archive/。',
  'Topic profile: preferences and knowledge about a subject such as food or travel.':
    '主题档案：关于某个领域（比如饮食、旅行）的偏好和知识。',
  'Maintained during nightly consolidation; your edits are kept.': '夜间整理时维护；你的修改会保留。',
  'Preferences and knowledge organized by topic.': '按主题整理的偏好和知识。',
  'Archive of completed projects and infrequently used content. Not included in conversation context; searched when needed.':
    '已完成的项目和不常用内容的归档。不放进对话上下文，需要时再搜索。',
  'A file in the memory directory. The agent reads it as needed using INDEX.md and may update it during consolidation.':
    '记忆目录里的一个文件。agent 按 INDEX.md 需要时读取，整理时可能更新。',
  // The host's refusals.
  'This is not a file in memory.': '这不是记忆里的文件。',
  'This file does not exist.': '这个文件不存在。',
  'This file is read-only.': '这个文件是只读的。',
  'A file is limited to {count} characters.': '文件最多 {count} 个字符。',
  'This file is too large to edit here.': '这个文件太大，不能在这里编辑。',
  'This file has changed. Reopen it before editing.': '这个文件已经改过了。请重新打开再编辑。',
  'Memory is being updated; try again in a moment.': '记忆正在更新，请稍后再试。',
  'Version history is not available.': '没有版本历史。',
  'This file does not exist in that version.': '那个版本里没有这个文件。',
};
