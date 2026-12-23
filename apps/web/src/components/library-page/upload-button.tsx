import { FileUp, FolderUp, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import {
  checkFiles,
  checkFolder,
  emptyFilesMessage,
  folderSize,
  type PendingFile,
  type PickedFolder,
  pickedFolders,
  prepareFile,
  prepareFolder,
  type TakenFile,
  wireFiles,
} from '@/lib/chat/attachments.ts';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { t } from '@/lib/i18n.ts';

/** Which of the picked files and folders fit a message's limits, and the first reason one did not. */
function fitting(files: File[], folders: PickedFolder[]) {
  const empty = files.filter(file => file.size === 0);
  const usable = files.filter(file => file.size > 0);
  const { accepted, error } = checkFiles([], usable);
  const taken: TakenFile[] = accepted.map(index => ({ size: usable[index]!.size }));
  let problem = (empty.length > 0 && emptyFilesMessage(empty.map(file => file.name))) || error;
  const okFolders = folders.filter(folder => {
    const why = checkFolder(taken, folder);
    if (why) problem ||= why;
    else taken.push({ size: folderSize(folder), files: folder.files.length });
    return !why;
  });
  return { files: accepted.map(index => usable[index]!), folders: okFolders, problem };
}

/**
 * Library → Upload: files or a folder saved into the agent's workspace and listed here, with no message and no reply.
 * The limits are a message's (attachments.ts), and the host checks everything again; pictures keep their original size.
 */
export function LibraryUpload() {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  const filesRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const upload = async (picked: File[], pickedFolders: PickedFolder[]) => {
    const { files, folders, problem } = fitting(picked, pickedFolders);
    if (problem) session.fail(problem);
    if (!files.length && !folders.length) return;
    setBusy(true);
    try {
      const prepared: PendingFile[] = await Promise.all([
        ...files.map((file, id) => prepareFile(file, id)),
        ...folders.map((folder, id) => prepareFolder(folder, files.length + id)),
      ]);
      // The answer is the whole list, which every view of the uploads shows at once.
      await session.domains.library.addUploads(wireFiles(prepared));
    } catch (reason) {
      if (!isUnavailable(reason)) session.fail(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <input
        ref={filesRef}
        type="file"
        multiple
        hidden
        onChange={event => {
          void upload([...(event.target.files ?? [])], []);
          event.target.value = '';
        }}
      />
      <input
        ref={folderRef}
        type="file"
        hidden
        {...{ webkitdirectory: '' }}
        onChange={event => {
          void upload([], pickedFolders([...(event.target.files ?? [])]));
          event.target.value = '';
        }}
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={offline || busy}
          render={<Button variant="outline" size="sm" className="rounded-full" aria-label={t('Upload')} />}
        >
          {busy ? <Spinner /> : <Upload />}
          {busy ? t('Uploading…') : t('Upload')}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto">
          <DropdownMenuItem onClick={() => filesRef.current?.click()}>
            <FileUp />
            {t('Upload files')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => folderRef.current?.click()}>
            <FolderUp />
            {t('Upload folder')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
