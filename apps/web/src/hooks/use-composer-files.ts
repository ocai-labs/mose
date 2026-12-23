import { useEffect, useRef, useState } from 'react';
import {
  checkFiles,
  checkFolder,
  folderSize,
  type PendingFile,
  type PickedFolder,
  prepareFile,
  prepareFolder,
  type TakenFile,
} from '@/lib/chat/attachments.ts';
import { useServices } from '@/lib/connection/context.ts';
import { notSent } from '@/lib/connection/files-message.ts';

/** A file as the limits count it. */
const takenOf = ({ id, size, members }: PendingFile) => ({ id, size, ...(members ? { files: members.length } : {}) });

/**
 * The composer's documents and folders: checked against the limits as they are added (attachments.ts), read while
 * their tiles show a spinner, and uploaded into the Library (session.files.send) when the message is sent; kept per
 * conversation, like the draft. `nextId` is the composer's, so images and files keep the order they were added in
 * (it starts after the ids of the files kept here, see firstFreeId); `onPreparing` counts the ones still being read,
 * `onError` says why one was refused.
 */
export function useComposerFiles(
  conversation: string,
  nextId: { current: number },
  onPreparing: (change: number) => void,
  onError: (text: string) => void,
) {
  const { session } = useServices();
  const [files, setFiles] = useState<PendingFile[]>(() => [...session.files.draft(conversation)]);
  useEffect(() => session.files.setDraft(conversation, files), [session, conversation, files]);
  // Attached plus still being read, so quick successive adds respect the limits.
  const taken = useRef<(TakenFile & { id: number })[]>(files.map(takenOf));

  const prepare = (id: number, entry: TakenFile, read: (id: number) => Promise<PendingFile>) => {
    taken.current = [...taken.current, { id, ...entry }];
    onPreparing(1);
    read(id)
      .then(
        pending => setFiles(list => [...list, pending].sort((one, other) => one.id - other.id)),
        (reason: Error) => {
          taken.current = taken.current.filter(item => item.id !== id);
          onError(reason.message);
        },
      )
      .finally(() => onPreparing(-1));
  };

  /** Takes what fits of the documents and folders (folders after the files picked with them, so the totals count
   * both); the first reason one did not fit, or ''. */
  const add = (documents: File[], folders: PickedFolder[]): string => {
    const { accepted, error } = checkFiles(taken.current, documents);
    for (const index of accepted) {
      const file = documents[index]!;
      prepare(nextId.current++, { size: file.size }, id => prepareFile(file, id));
    }
    let folderError = '';
    for (const folder of folders) {
      const problem = checkFolder(taken.current, folder);
      if (problem) folderError ||= problem;
      else
        prepare(nextId.current++, { size: folderSize(folder), files: folder.files.length }, id =>
          prepareFolder(folder, id),
        );
    }
    return error || folderError;
  };

  const remove = (id: number) => {
    taken.current = taken.current.filter(entry => entry.id !== id);
    setFiles(list => list.filter(file => file.id !== id));
  };

  /** The files that went up into the Library leave the tray; any added meanwhile stay. */
  const uploaded = (sent: readonly PendingFile[]) => {
    taken.current = notSent(taken.current, sent, file => file.id);
    setFiles(list => notSent(list, sent, file => file.id));
  };

  return { files, add, remove, uploaded };
}

/** The first id the composer can give: after those of the files a conversation kept, so the tiles' keys stay unique. */
export const firstFreeId = (files: readonly PendingFile[]) => Math.max(-1, ...files.map(file => file.id)) + 1;
