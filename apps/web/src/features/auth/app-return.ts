/**
 * Where the approval page sends the person back to the Opsifier app once they have answered. Fixed,
 * and it carries no secret: the app collects its session with the device code only it holds, so
 * another app answering to this address learns nothing.
 */
export const APP_RETURN_URL = "opsifier://auth/done";

/** Closes the app's sign-in sheet on iOS, and brings the app back to the front on Android. */
export function returnToApp(): void {
  window.location.assign(APP_RETURN_URL);
}
