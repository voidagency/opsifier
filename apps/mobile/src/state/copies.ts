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

/** When the app starts: the copies of a message left unsent, or that the app was closed on. */
export function forgetAllCopies(): void {
  for (const folder of ["ImagePicker", "DocumentPicker", "ImageManipulator"]) {
    discard(() => new Directory(Paths.cache, folder));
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
