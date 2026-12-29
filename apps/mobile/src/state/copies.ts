import { Directory, File, Paths } from "expo-file-system";

/**
 * The phone hands over a copy of each picture and file chosen for a message, in this app's cache, and
 * never takes it back. A copy goes as soon as it has been read, sent or left out: what was joined to a
 * message is kept by the panel it was sent to, not by the phone.
 */
export function forgetCopies(uris: readonly string[]): void {
  for (const uri of uris) {
    // In the app's own cache and nowhere else: a copy, never the person's own file.
    if (/\/caches?\//i.test(uri)) {
      discard(() => new File(uri));
    }
  }
}

/**
 * iOS makes one more copy of a file on its way from the phone's files to this app, in the app's temporary
 * folder, and leaves it there. It goes as soon as the app has its own.
 */
export function forgetReceivedFiles(): void {
  for (const folder of temporaryFolders(/-Inbox$/)) {
    // What is inside, not the folder: the system puts the next file there.
    for (const copy of list(folder)) {
      discard(() => copy);
    }
  }
}

/** When the app starts: the copies of a message left unsent, or that the app was closed on. */
export function forgetAllCopies(): void {
  for (const folder of ["ImagePicker", "DocumentPicker", "ImageManipulator"]) {
    discard(() => new Directory(Paths.cache, folder));
  }
  forgetReceivedFiles();
  // What a preview's own form was given: no page is open yet.
  for (const folder of temporaryFolders(/^WKFileUploadPanel-/)) {
    discard(() => folder);
  }
}

/** The folders of iOS's temporary folder whose name says what they are for. None on Android. */
function temporaryFolders(name: RegExp): Directory[] {
  const home = /^(.*)\/Library\/Caches\/?$/.exec(Paths.cache.uri)?.[1];
  return home === undefined
    ? []
    : list(new Directory(home, "tmp")).filter(
        (entry): entry is Directory => entry instanceof Directory && name.test(entry.name),
      );
}

function list(folder: Directory): (File | Directory)[] {
  try {
    return folder.exists ? folder.list() : [];
  } catch {
    return [];
  }
}

function discard(find: () => File | Directory): void {
  try {
    const copy = find();
    if (copy.exists) {
      copy.delete();
    }
  } catch {
    // The system empties the cache when it likes: a copy that is already gone is not a problem to tell.
  }
}
