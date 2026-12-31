import { describe, expect, it } from "vitest";
import { volumeNameFor } from "./volume-name";

describe("the name of a volume for a folder", () => {
  it("is the folder's own, as volumes are named", () => {
    expect(volumeNameFor("/var/www/html/sites/default/files", [])).toBe("files");
    expect(volumeNameFor("/app/Public Uploads_2/", [])).toBe("public-uploads-2");
    expect(volumeNameFor("/home/node/.n8n", [])).toBe("n8n");
    expect(volumeNameFor(`/app/${"long-".repeat(20)}`, []).length).toBeLessThanOrEqual(40);
    expect(volumeNameFor("/données", [])).toBe("donn-es");
    expect(volumeNameFor("/日本", [])).toBe("data");
  });

  it("is one that no other volume of the service has", () => {
    expect(volumeNameFor("/a/files", ["files", "files-2", "other"])).toBe("files-3");
  });
});
