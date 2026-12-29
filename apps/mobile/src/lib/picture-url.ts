/** The bytes of a picture the panel sent, as an address the phone can show and a message can carry. */
export function pictureUrl(bytes: Uint8Array): string {
  const type = bytes[0] === 0x89 ? "image/png" : bytes[0] === 0x52 ? "image/webp" : "image/jpeg";
  let binary = "";
  for (let at = 0; at < bytes.length; at += 8_192) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 8_192));
  }
  return `data:${type};base64,${btoa(binary)}`;
}
